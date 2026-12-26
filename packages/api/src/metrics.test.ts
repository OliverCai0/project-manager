/** PM-37: metrics aggregates on fixture data. */
import { apiTokens, type Db, generateToken, runnerSamples, runners, runs } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import { computeMetrics, percentile } from "./services/metrics";

let db: Db;
let close: () => Promise<void>;
let api: Api;
let token = "";
let appId = "";
const NOW = new Date("2026-12-26T12:00:00Z");
const at = (iso: string) => new Date(iso);

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  const t = generateToken();
  await db
    .insert(apiTokens)
    .values({ name: "o", principal: "user:owner", tokenHash: t.hash, prefix: t.prefix, scopes: ["admin"] });
  token = t.token;
  const res = await req("POST", "/apps", { key: "MT", name: "Metrics" });
  appId = res.body.id;
});
afterEach(async () => close());

// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
async function req(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await api.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function run(issueId: string, o: Partial<typeof runs.$inferInsert>) {
  await db.insert(runs).values({ issueId, appId, agent: "agent:worker", leaseExpiresAt: NOW, ...o });
}

describe("percentile", () => {
  it("uses nearest rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([10], 90)).toBe(10);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
  });
});

describe("computeMetrics", () => {
  it("is all zeros/nulls with no data", async () => {
    const m = await computeMetrics(db, { days: 7, now: NOW });
    expect(m.totals).toEqual({ runs: 0, succeeded: 0, failed: 0, cancelled: 0 });
    expect(m.successRate).toBeNull();
    expect(m.durationMs).toEqual({ median: null, p90: null });
    expect(m.perDay).toHaveLength(7);
    expect(m.perDay.at(-1)?.date).toBe("2026-12-26");
    expect(m.byModel).toEqual([]);
    expect(m.runners).toEqual([]);
  });

  it("aggregates runs, durations, attempts, models and queue depth", async () => {
    const a = (await req("POST", "/apps/MT/issues", { title: "A", state: "in_progress" })).body;
    const b = (await req("POST", "/apps/MT/issues", { title: "B", state: "in_progress" })).body;
    await req("POST", "/apps/MT/issues", { title: "ready", state: "todo" });

    // Issue A: failed attempt 1 (10 min), succeeded attempt 2 (20 min) — yesterday/today.
    await run(a.id, {
      status: "failed",
      attempt: 1,
      createdAt: at("2026-12-25T10:00:00Z"),
      startedAt: at("2026-12-25T10:00:00Z"),
      finishedAt: at("2026-12-25T10:10:00Z"),
      model: "sonnet",
      // A legacy (pre-PM-66) flat usage row is still counted.
      usage: { model: "sonnet", inputTokens: 100, outputTokens: 50, costUsd: 0.5 } as never,
    });
    await run(a.id, {
      status: "succeeded",
      attempt: 2,
      createdAt: at("2026-12-26T09:00:00Z"),
      startedAt: at("2026-12-26T09:00:00Z"),
      finishedAt: at("2026-12-26T09:20:00Z"),
      model: "sonnet",
      // Per-model usage (PM-66): worker on sonnet + reviewer on haiku in one run.
      usage: {
        sonnet: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 1000, costUsd: 1.25 },
        haiku: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
      },
    });
    // Issue B: an infra-cancelled run (excluded from success rate and durations), haiku, no usage.
    await run(b.id, {
      status: "cancelled",
      attempt: 1,
      createdAt: at("2026-12-26T08:00:00Z"),
      startedAt: at("2026-12-26T08:00:00Z"),
      finishedAt: at("2026-12-26T09:00:00Z"),
      model: "haiku",
    });
    // Outside the 7-day window: ignored.
    await run(b.id, {
      status: "succeeded",
      attempt: 1,
      createdAt: at("2026-12-01T08:00:00Z"),
      model: "opus",
    });

    const m = await computeMetrics(db, { days: 7, now: NOW });
    expect(m.totals).toEqual({ runs: 3, succeeded: 1, failed: 1, cancelled: 1 });
    expect(m.successRate).toBe(0.5);
    expect(m.durationMs).toEqual({ median: 10 * 60_000, p90: 20 * 60_000 });
    expect(m.attemptsPerIssue).toBe(1.5); // A reached 2, B reached 1
    expect(m.queueDepth).toBe(1);
    expect(m.perDay.find((d) => d.date === "2026-12-25")).toMatchObject({ failed: 1, succeeded: 0 });
    expect(m.perDay.find((d) => d.date === "2026-12-26")).toMatchObject({ succeeded: 1, cancelled: 1 });

    const sonnet = m.byModel.find((x) => x.model === "sonnet");
    expect(sonnet).toMatchObject({
      runs: 2,
      inputTokens: 300,
      outputTokens: 150,
      cacheReadTokens: 1000,
      costUsd: 1.75,
    });
    // haiku: the cancelled run (no usage) + the reviewer step of A's second run.
    expect(m.byModel.find((x) => x.model === "haiku")).toMatchObject({
      runs: 2,
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(m.byModel.some((x) => x.model === "opus")).toBe(false);
  });

  it("buckets the last 24h of runner samples", async () => {
    const [r] = await db.insert(runners).values({ name: "mac", principal: "runner:mac" }).returning();
    const id = r?.id as string;
    await db.insert(runnerSamples).values([
      {
        runnerId: id,
        availableMemoryBytes: 4e9,
        swapUsedBytes: 1e9,
        loadAvg1: 2,
        createdAt: at("2026-12-26T11:00:00Z"),
      },
      {
        runnerId: id,
        availableMemoryBytes: 6e9,
        swapUsedBytes: 1e9,
        loadAvg1: 4,
        createdAt: at("2026-12-26T11:05:00Z"),
      },
      { runnerId: id, availableMemoryBytes: 8e9, createdAt: at("2026-12-26T06:00:00Z") },
      { runnerId: id, availableMemoryBytes: 1e9, createdAt: at("2026-12-24T06:00:00Z") }, // >24h: ignored
    ]);
    const m = await computeMetrics(db, { now: NOW });
    expect(m.runners).toHaveLength(1);
    const pts = m.runners[0]?.points ?? [];
    expect(pts).toHaveLength(2);
    expect(pts[0]).toMatchObject({ availableGb: 8, swapGb: null, load1: null });
    expect(pts[1]).toMatchObject({ availableGb: 5, swapGb: 1, load1: 3 }); // 11:00 and 11:05 share a 15-min bucket
  });

  it("clamps days and serves GET /metrics", async () => {
    expect((await computeMetrics(db, { days: 0, now: NOW })).days).toBe(1);
    expect((await computeMetrics(db, { days: 500, now: NOW })).days).toBe(90);
    const r = await req("GET", "/metrics?days=3");
    expect(r.status).toBe(200);
    expect(r.body.perDay).toHaveLength(3);
  });
});
