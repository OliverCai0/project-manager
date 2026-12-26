import { apiTokens, type Db, generateToken, runnerSamples, runners, runs } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Api, createApi } from "./app";

let db: Db;
let close: () => Promise<void>;
let api: Api;
const tok: Record<string, string> = {};
// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
type Res = { status: number; body: any };

async function call(method: string, path: string, body?: unknown, who = "runner"): Promise<Res> {
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${tok[who]}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function mkToken(name: string, principal: string, scopes: string[]) {
  const t = generateToken();
  await db.insert(apiTokens).values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes });
  tok[name] = t.token;
}

let seq = 0;
async function newApp() {
  const key = `R${++seq}X`;
  expect((await call("POST", "/apps", { key, name: key }, "owner")).status).toBe(201);
  return key;
}
const issue = async (key: string, body: Record<string, unknown>) =>
  (await call("POST", `/apps/${key}/issues`, { state: "todo", ...body }, "owner")).body;
const claim = (key: string, who = "runner", runnerName = "mac") =>
  call("POST", "/runs/claim", { runnerName, appKeys: [key], agent: "agent:worker" }, who);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  await mkToken("owner", "user:owner", ["admin"]);
  await mkToken("runner", "runner:mac", ["read", "write"]);
  await mkToken("other", "runner:other", ["read", "write"]);
  await mkToken("agent", "agent:worker", ["read", "write"]);
  expect((await call("POST", "/runners/heartbeat", { name: "mac", hostname: "mbp" })).status).toBe(200);
  expect((await call("POST", "/runners/heartbeat", { name: "other" }, "other")).status).toBe(200);
});

afterAll(async () => close());

beforeEach(async () => {
  await call("PUT", "/settings/pause", { paused: false }, "owner");
});

describe("runners", () => {
  it("cannot hijack another principal's runner name", async () => {
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "other")).status).toBe(403);
  });
  it("lists runners as online", async () => {
    const { body } = await call("GET", "/runners");
    expect(body.runners.find((r: { name: string }) => r.name === "mac")).toMatchObject({ online: true });
  });
  it("lists host, status, last heartbeat and the current run", async () => {
    const key = await newApp();
    const i = await issue(key, { title: "visible in runner list" });
    await claim(key);
    const { body } = await call("GET", "/runners");
    const mac = body.runners.find((r: { name: string }) => r.name === "mac");
    expect(mac).toMatchObject({ hostname: "mbp", online: true });
    expect(new Date(mac.lastHeartbeatAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(mac.activeRuns).toEqual([
      expect.objectContaining({ issueRef: i.ref, issueTitle: "visible in runner list", status: "claimed" }),
    ]);
  });
  it("must register before claiming", async () => {
    const key = await newApp();
    const res = await call("POST", "/runs/claim", { runnerName: "ghost", appKeys: [key] });
    expect(res.status).toBe(409);
  });
});

describe("runner resource stats (PM-36)", () => {
  const stats = (n: number) => ({
    availableMemoryBytes: n,
    swapUsedBytes: 100,
    loadAvg: [1, 2, 3],
    cpuCount: 8,
    activeRuns: 1,
  });

  it("stores the latest stats and preflight problem, returned by GET /runners", async () => {
    expect(
      (
        await call("POST", "/runners/heartbeat", {
          name: "stats-runner",
          stats: stats(2_000_000_000),
          lastPreflightProblem: "claude CLI not logged in",
        })
      ).status,
    ).toBe(200);
    const { body } = await call("GET", "/runners");
    const r = body.runners.find((x: { name: string }) => x.name === "stats-runner");
    expect(r).toMatchObject({
      availableMemoryBytes: 2_000_000_000,
      swapUsedBytes: 100,
      loadAvg1: 1,
      loadAvg5: 2,
      loadAvg15: 3,
      cpuCount: 8,
      activeRunsCount: 1,
      lastPreflightProblem: "claude CLI not logged in",
    });
  });

  it("downsamples to at most one row per runner per minute and prunes rows older than 7 days", async () => {
    const name = "samples-runner";
    const base = new Date("2026-01-01T00:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(base);
    await call("POST", "/runners/heartbeat", { name, stats: stats(1) });
    vi.setSystemTime(new Date(base.getTime() + 10_000)); // 10s later: same minute, no new sample
    await call("POST", "/runners/heartbeat", { name, stats: stats(2) });
    vi.setSystemTime(new Date(base.getTime() + 61_000)); // past the 1/min window: a new sample
    await call("POST", "/runners/heartbeat", { name, stats: stats(3) });

    const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.name, name));
    if (!runner) throw new Error("runner not found");
    const samples = await db
      .select()
      .from(runnerSamples)
      .where(eq(runnerSamples.runnerId, runner.id))
      .orderBy(asc(runnerSamples.createdAt));
    expect(samples.map((s) => s.availableMemoryBytes)).toEqual([1, 3]);

    // 8 days later, the next heartbeat prunes everything older than 7 days.
    vi.setSystemTime(new Date(base.getTime() + 8 * 24 * 60 * 60_000));
    await call("POST", "/runners/heartbeat", { name, stats: stats(4) });
    const afterPrune = await db.select().from(runnerSamples).where(eq(runnerSamples.runnerId, runner.id));
    expect(afterPrune.map((s) => s.availableMemoryBytes)).toEqual([4]);

    vi.useRealTimers();
  });
});

describe("runner remote control (PM-57)", () => {
  it("delivers a command once via heartbeat, the runner acknowledges it, and it shows as done", async () => {
    await call("POST", "/runners/heartbeat", { name: "ctrl-drain" });
    const issued = await call("POST", "/runners/ctrl-drain/commands", { command: "drain" }, "owner");
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({ pendingCommand: "drain" });

    // Delivered (and redelivered, since it hasn't been acked yet) via the heartbeat response.
    const hb1 = await call("POST", "/runners/heartbeat", { name: "ctrl-drain" });
    expect(hb1.body).toMatchObject({ draining: false, command: { type: "drain" } });
    const hb2 = await call("POST", "/runners/heartbeat", { name: "ctrl-drain" });
    expect(hb2.body.command).toMatchObject({ type: "drain" });

    // The runner acknowledges it on its next heartbeat.
    const hb3 = await call("POST", "/runners/heartbeat", { name: "ctrl-drain", ack: "drain" });
    expect(hb3.body).toMatchObject({ draining: true, command: null });

    const { body } = await call("GET", "/runners");
    const r = body.runners.find((x: { name: string }) => x.name === "ctrl-drain");
    expect(r).toMatchObject({ draining: true, lastCommand: "drain", pendingCommand: null });

    // Resume: another command, delivered once, acked, draining flips back off.
    await call("POST", "/runners/ctrl-drain/commands", { command: "resume" }, "owner");
    await call("POST", "/runners/heartbeat", { name: "ctrl-drain", ack: "resume" });
    const after = await call("GET", "/runners");
    expect(after.body.runners.find((x: { name: string }) => x.name === "ctrl-drain")).toMatchObject({
      draining: false,
      lastCommand: "resume",
    });
  });

  it("restart/update_now are delivered and acked without changing draining", async () => {
    await call("POST", "/runners/heartbeat", { name: "ctrl-restart" });
    await call("POST", "/runners/ctrl-restart/commands", { command: "restart" }, "owner");
    const hb = await call("POST", "/runners/heartbeat", { name: "ctrl-restart" });
    expect(hb.body.command).toMatchObject({ type: "restart" });
    await call("POST", "/runners/heartbeat", { name: "ctrl-restart", ack: "restart" });
    const { body } = await call("GET", "/runners");
    expect(body.runners.find((x: { name: string }) => x.name === "ctrl-restart")).toMatchObject({
      draining: false,
      lastCommand: "restart",
      pendingCommand: null,
    });
  });

  it("only user: principals can issue commands; agent and runner tokens get 403", async () => {
    await call("POST", "/runners/heartbeat", { name: "ctrl-forbidden" });
    expect(
      (await call("POST", "/runners/ctrl-forbidden/commands", { command: "drain" }, "agent")).status,
    ).toBe(403);
    expect(
      (await call("POST", "/runners/ctrl-forbidden/commands", { command: "drain" }, "runner")).status,
    ).toBe(403);
    expect(
      (await call("POST", "/runners/ctrl-forbidden/commands", { command: "drain" }, "owner")).status,
    ).toBe(200);
  });

  it("records a structured event feed that never leaks a secret-looking value", async () => {
    await call("POST", "/runners/heartbeat", { name: "ctrl-events" });
    await call("POST", "/runners/heartbeat", {
      name: "ctrl-events",
      events: [{ type: "gate", message: "token pm_abcdefghijklmnopqrstuvwxyz01234567 leaked" }],
    });
    const { body } = await call("GET", "/runners/ctrl-events/events");
    const gateEvent = body.events.find((e: { type: string }) => e.type === "gate");
    expect(gateEvent.message).not.toMatch(/pm_[A-Za-z0-9_-]{20,}/);
    expect(gateEvent.message).toBe("token [redacted] leaked");
  });

  it("keeps only the last ~50 runner events", async () => {
    await call("POST", "/runners/heartbeat", { name: "ctrl-prune" });
    for (let i = 0; i < 55; i++) {
      await call("POST", "/runners/heartbeat", {
        name: "ctrl-prune",
        events: [{ type: "gate", message: `problem ${i}` }],
      });
    }
    const { body } = await call("GET", "/runners/ctrl-prune/events");
    expect(body.events).toHaveLength(50);
    expect(body.events.at(-1).message).toBe("problem 54");
    expect(body.events[0].message).toBe("problem 5");
  });
});

describe("claiming", () => {
  it("claims the highest-priority ready issue and skips ineligible ones", async () => {
    const key = await newApp();
    await issue(key, { title: "epic", priority: 1, labels: ["epic"] });
    await issue(key, { title: "needs owner", priority: 1, labels: ["needs-owner"] });
    await issue(key, { title: "assigned", priority: 1, assignee: "agent:someone" });
    await issue(key, { title: "backlog", priority: 1, state: "backlog" });
    const blocker = await issue(key, { title: "blocker", priority: 4 });
    const blocked = await issue(key, { title: "blocked", priority: 1 });
    await call("POST", `/issues/${blocked.ref}/dependencies`, { blockedByRef: blocker.ref }, "owner");
    const low = await issue(key, { title: "low", priority: 3 });

    const first = await claim(key);
    expect(first.status).toBe(200);
    expect(first.body.issue.ref).toBe(low.ref); // priority 3 beats blocker's 4; blocked/epic/etc skipped
    expect(first.body.issue).toMatchObject({ state: "in_progress", assignee: "agent:worker" });
    expect(first.body.run).toMatchObject({ status: "claimed", attempt: 1 });

    const second = await claim(key);
    expect(second.body.issue.ref).toBe(blocker.ref);
    expect((await claim(key)).body.run).toBeNull(); // nothing else is eligible
  });

  it("never claims the same issue twice under concurrent claims", async () => {
    const key = await newApp();
    await Promise.all([1, 2, 3].map((n) => issue(key, { title: `c${n}` })));
    const results = await Promise.all(Array.from({ length: 8 }, () => claim(key)));
    const refs = results.map((r) => r.body.issue?.ref).filter(Boolean);
    expect(refs).toHaveLength(3);
    expect(new Set(refs).size).toBe(3);
  });

  it("global pause stops claims and only admins can toggle it", async () => {
    const key = await newApp();
    await issue(key, { title: "waiting" });
    expect((await call("PUT", "/settings/pause", { paused: true }, "runner")).status).toBe(403);
    expect(
      (await call("PUT", "/settings/pause", { paused: true, reason: "maintenance" }, "owner")).body,
    ).toMatchObject({
      paused: true,
      reason: "maintenance",
    });
    expect((await claim(key)).body).toMatchObject({ run: null, paused: true });
    await call("PUT", "/settings/pause", { paused: false }, "owner");
    expect((await claim(key)).body.issue.title).toBe("waiting");
  });
});

describe("run lifecycle", () => {
  it("heartbeat extends the lease and marks running; events append and list in order", async () => {
    const key = await newApp();
    await issue(key, { title: "work" });
    const { run } = (await claim(key)).body;
    const before = new Date(run.leaseExpiresAt).getTime();
    await new Promise((r) => setTimeout(r, 20));
    const hb = await call("POST", `/runs/${run.id}/heartbeat`, { status: "running", branch: "agent/x" });
    expect(hb.body).toMatchObject({ continue: true, paused: false });
    expect(hb.body.run.status).toBe("running");
    expect(hb.body.run.startedAt).toBeTruthy();
    expect(new Date(hb.body.run.leaseExpiresAt).getTime()).toBeGreaterThan(before);

    await call("POST", `/runs/${run.id}/events`, {
      events: [
        { type: "log", message: "a" },
        { type: "tool", message: "b" },
      ],
    });
    await call("POST", `/runs/${run.id}/events`, { events: [{ type: "log", message: "c" }] });
    const all = (await call("GET", `/runs/${run.id}/events`)).body.events;
    expect(all.map((e: { message: string }) => e.message)).toEqual(["a", "b", "c"]);
    const after = (await call("GET", `/runs/${run.id}/events?after=${all[1].id}`)).body.events;
    expect(after.map((e: { message: string }) => e.message)).toEqual(["c"]);
  });

  it("other runners cannot touch a run", async () => {
    const key = await newApp();
    await issue(key, { title: "mine" });
    const { run } = (await claim(key)).body;
    expect((await call("POST", `/runs/${run.id}/heartbeat`, {}, "other")).status).toBe(403);
    expect((await call("POST", `/runs/${run.id}/finish`, { status: "failed" }, "other")).status).toBe(403);
  });

  it("success records PR + usage and leaves the issue to the agent", async () => {
    const key = await newApp();
    const i = await issue(key, { title: "ship" });
    const { run } = (await claim(key)).body;
    const fin = await call("POST", `/runs/${run.id}/finish`, {
      status: "succeeded",
      prUrl: "https://github.com/o/r/pull/1",
      summary: "done",
      usage: { claude: { inputTokens: 10, outputTokens: 5 } },
    });
    expect(fin.body).toMatchObject({ status: "succeeded", prUrl: "https://github.com/o/r/pull/1" });
    expect((await call("GET", `/issues/${i.ref}`)).body).toMatchObject({
      state: "in_progress",
      attemptCount: 0,
    });
    expect((await call("POST", `/runs/${run.id}/finish`, { status: "failed" })).status).toBe(409);
    const hb = await call("POST", `/runs/${run.id}/heartbeat`, {});
    expect(hb.body.continue).toBe(false);
  });

  it("usage can be additively merged onto a run even after it finished (PM-66: PR keeper conflict resolution)", async () => {
    const key = await newApp();
    await issue(key, { title: "ship" });
    const { run } = (await claim(key)).body;
    await call("POST", `/runs/${run.id}/finish`, {
      status: "succeeded",
      summary: "done",
      usage: { claude: { inputTokens: 10, outputTokens: 5 } },
    });
    const added = await call("POST", `/runs/${run.id}/usage`, {
      usage: { claude: { inputTokens: 1 }, haiku: { inputTokens: 2 } },
    });
    expect(added.status).toBe(200);
    expect(added.body.usage).toEqual({
      claude: { inputTokens: 11, outputTokens: 5 },
      haiku: { inputTokens: 2 },
    });
    expect((await call("GET", `/runs/${run.id}`)).body.usage).toEqual(added.body.usage);
    expect((await call("POST", `/runs/${run.id}/usage`, { usage: { claude: {} } }, "other")).status).toBe(
      403,
    );
  });

  it("failure re-queues the issue and blocks it after 3 attempts", async () => {
    const key = await newApp();
    const i = await issue(key, { title: "flaky" });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { run } = (await claim(key)).body;
      expect(run.attempt).toBe(attempt);
      await call("POST", `/runs/${run.id}/finish`, { status: "failed", error: `boom ${attempt}` });
    }
    expect((await call("GET", `/issues/${i.ref}`)).body).toMatchObject({
      state: "blocked",
      attemptCount: 3,
      assignee: null,
    });
    expect((await claim(key)).body.run).toBeNull();
    const types = (await call("GET", `/issues/${i.ref}/activity`)).body.activity.map(
      (a: { type: string }) => a.type,
    );
    expect(types.filter((t: string) => t === "run.failed")).toHaveLength(3);
  });

  it("cancelled runs re-queue without consuming an attempt", async () => {
    const key = await newApp();
    const i = await issue(key, { title: "interrupted" });
    const { run } = (await claim(key)).body;
    await call("POST", `/runs/${run.id}/finish`, { status: "cancelled", error: "runner shutting down" });
    expect((await call("GET", `/issues/${i.ref}`)).body).toMatchObject({
      state: "todo",
      attemptCount: 0,
      infraCancelCount: 0,
      assignee: null,
    });
  });

  describe("infra cancellation cap (PM-47)", () => {
    it("blocks after 5 consecutive infra cancellations and comments with the recent errors", async () => {
      const key = await newApp();
      const i = await issue(key, { title: "always crashes the same way" });
      for (let n = 1; n <= 5; n++) {
        const { run } = (await claim(key)).body;
        await call("POST", `/runs/${run.id}/finish`, {
          status: "cancelled",
          error: `agent error: connection reset (try ${n})`,
        });
      }
      expect((await call("GET", `/issues/${i.ref}`)).body).toMatchObject({
        state: "blocked",
        attemptCount: 0, // infra cancellations never burn an attempt
        infraCancelCount: 5,
        assignee: null,
      });
      expect((await claim(key)).body.run).toBeNull(); // blocked issues aren't claimable
      const { comments } = (await call("GET", `/issues/${i.ref}/comments`)).body;
      const last = comments[comments.length - 1];
      expect(last.body).toContain("5 consecutive infrastructure-classified cancellations");
      for (let n = 1; n <= 5; n++) expect(last.body).toContain(`try ${n}`);
    });

    it("a non-infra cancellation (e.g. owner pause) does not count toward the infra cap", async () => {
      const key = await newApp();
      const i = await issue(key, { title: "flaky runner, not the issue's fault" });
      for (let n = 1; n <= 5; n++) {
        const { run } = (await claim(key)).body;
        await call("POST", `/runs/${run.id}/finish`, { status: "cancelled", error: "runner shutting down" });
      }
      expect((await call("GET", `/issues/${i.ref}`)).body).toMatchObject({
        state: "todo",
        infraCancelCount: 0,
      });
    });

    it("a success resets the consecutive infra-cancel streak", async () => {
      const key = await newApp();
      const i = await issue(key, { title: "recovers" });
      for (let n = 1; n <= 4; n++) {
        const { run } = (await claim(key)).body;
        await call("POST", `/runs/${run.id}/finish`, {
          status: "cancelled",
          error: `agent error: socket hang up (try ${n})`,
        });
      }
      expect((await call("GET", `/issues/${i.ref}`)).body.infraCancelCount).toBe(4);

      const { run } = (await claim(key)).body;
      await call("POST", `/runs/${run.id}/finish`, { status: "succeeded", summary: "fixed itself" });
      expect((await call("GET", `/issues/${i.ref}`)).body.infraCancelCount).toBe(0);
      // the agent would normally move the issue itself; put it back up for grabs
      await call("PATCH", `/issues/${i.ref}`, { state: "todo", assignee: null }, "owner");

      // and the streak must restart from zero, not resume
      for (let n = 1; n <= 4; n++) {
        const { run: r } = (await claim(key)).body;
        await call("POST", `/runs/${r.id}/finish`, {
          status: "cancelled",
          error: `agent error: socket hang up (try ${n})`,
        });
      }
      expect((await call("GET", `/issues/${i.ref}`)).body).toMatchObject({
        state: "todo",
        infraCancelCount: 4,
      });
    });

    it("a genuine failure resets the consecutive infra-cancel streak", async () => {
      const key = await newApp();
      const i = await issue(key, { title: "sometimes a real bug" });
      for (let n = 1; n <= 4; n++) {
        const { run } = (await claim(key)).body;
        await call("POST", `/runs/${run.id}/finish`, {
          status: "cancelled",
          error: `agent error: ECONNRESET (try ${n})`,
        });
      }
      expect((await call("GET", `/issues/${i.ref}`)).body.infraCancelCount).toBe(4);

      const { run } = (await claim(key)).body;
      await call("POST", `/runs/${run.id}/finish`, { status: "failed", error: "reviewer requested changes" });
      const after = (await call("GET", `/issues/${i.ref}`)).body;
      expect(after.infraCancelCount).toBe(0);
      expect(after.attemptCount).toBe(1); // the genuine failure itself still burns an attempt
    });
  });

  it("expired leases are re-queued on the next claim", async () => {
    const key = await newApp();
    const i = await issue(key, { title: "abandoned" });
    const { run } = (await claim(key)).body;
    await db
      .update(runs)
      .set({ leaseExpiresAt: sql`now() - interval '1 minute'` })
      .where(eq(runs.id, run.id));

    const next = await claim(key);
    expect(next.body.issue.ref).toBe(i.ref); // swept and immediately re-claimable
    expect(next.body.run.attempt).toBe(2);
    expect((await call("GET", `/runs/${run.id}`)).body).toMatchObject({
      status: "expired",
      error: "lease expired",
    });
    const hb = await call("POST", `/runs/${run.id}/heartbeat`, {});
    expect(hb.body.continue).toBe(false); // the old worker is told to stop
  });

  it("lists runs by issue and status", async () => {
    const key = await newApp();
    const i = await issue(key, { title: "listed" });
    await claim(key);
    const { body } = await call("GET", `/runs?issue=${i.ref}&status=claimed`);
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({ issueRef: i.ref, runnerName: "mac" });
  });
});
