/** PM-63: daily digest — content, once per local day, not before 8:00, retry on failed delivery. */
import { apiTokens, type Db, generateToken, runs } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import type { AlertMessage } from "./services/alerts";
import { computeDigest, formatDigestNotification, localDateHour, maybeSendDigest } from "./services/digest";

let db: Db;
let close: () => Promise<void>;
let api: Api;
let sent: AlertMessage[];
let fail: boolean;
const tok: Record<string, string> = {};
// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
type Res = { status: number; body: any };

async function call(method: string, path: string, body?: unknown, who = "owner"): Promise<Res> {
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${tok[who]}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const notify = async (m: AlertMessage) => {
  if (fail) throw new Error("ntfy down");
  sent.push(m);
};
// 2026-12-26 13:30 UTC = 08:30 America/New_York; 12:00 UTC = 07:00.
const AT_0830 = new Date("2026-12-26T13:30:00Z");
const AT_0700 = new Date("2026-12-26T12:00:00Z");
const NEXT_DAY_0830 = new Date("2026-12-27T13:30:00Z");
const send = (now: Date) => maybeSendDigest(db, { notify, baseUrl: "https://pm.example", now });

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  sent = [];
  fail = false;
  for (const [name, principal, scopes] of [
    ["owner", "user:owner", ["admin"]],
    ["runner", "runner:mac", ["read", "write"]],
  ] as const) {
    const t = generateToken();
    await db
      .insert(apiTokens)
      .values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes: [...scopes] });
    tok[name] = t.token;
  }
  expect((await call("POST", "/apps", { key: "DG", name: "Digest" })).status).toBe(201);
});
afterEach(async () => close());

const issue = async (body: Record<string, unknown>) => (await call("POST", "/apps/DG/issues", body)).body;
const withPr = async (i: { id: string; appId?: string }, prUrl: string) => {
  const app = (await call("GET", "/apps/DG")).body;
  await db.insert(runs).values({
    issueId: i.id,
    appId: app.id,
    agent: "agent:worker",
    status: "succeeded",
    leaseExpiresAt: new Date(),
    prUrl,
  });
};

describe("computeDigest", () => {
  it("summarizes shipped, open PRs, blocked, needs-owner and queue depth", async () => {
    const shipped = await issue({ title: "Ship me", state: "in_review" });
    await withPr(shipped, "https://github.com/o/r/pull/1");
    expect((await call("PATCH", `/issues/${shipped.ref}`, { state: "done" })).status).toBe(200);

    const lowPr = await issue({ title: "Low PR", state: "in_review", riskLevel: "low" });
    await withPr(lowPr, "https://github.com/o/r/pull/2");
    const medPr = await issue({ title: "Medium PR", state: "in_review", riskLevel: "medium" });
    await withPr(medPr, "https://github.com/o/r/pull/3");
    await issue({ title: "Stuck", state: "blocked" });
    await issue({ title: "Decide", state: "todo", labels: ["needs-owner"] });
    await issue({ title: "Ready one", state: "todo" });
    await issue({ title: "Created done but never moved", state: "done" });

    const d = await computeDigest(db, new Date(Date.now() + 1000));
    expect(d.shipped).toEqual([
      { ref: shipped.ref, title: "Ship me", prUrl: "https://github.com/o/r/pull/1" },
    ]);
    expect(d.openPrs.map((p) => [p.ref, p.waitingOn])).toEqual(
      expect.arrayContaining([
        [lowPr.ref, "checks"],
        [medPr.ref, "owner"],
      ]),
    );
    expect(d.blocked.map((b) => b.title)).toEqual(["Stuck"]);
    expect(d.needsOwner.map((b) => b.title)).toEqual(["Decide"]);
    // "Decide" and "Ready one" are both todo + unassigned + unblocked.
    expect(d.readyCount).toBe(2);

    const n = formatDigestNotification(d);
    expect(n.title).toContain("1 shipped");
    expect(n.title).toContain("2 open PRs (1 need you)");
    expect(n.body).toContain(`Needs your review: ${medPr.ref}`);
  });

  it("only counts things shipped in the last 24h", async () => {
    const i = await issue({ title: "Old", state: "todo" });
    await call("PATCH", `/issues/${i.ref}`, { state: "done" });
    const d = await computeDigest(db, new Date(Date.now() + 25 * 60 * 60_000));
    expect(d.shipped).toEqual([]);
  });

  it("an empty board says the queue is empty", async () => {
    const n = formatDigestNotification(await computeDigest(db));
    expect(n.title).toContain("0 shipped");
    expect(n.body).toContain("queue is empty");
  });
});

describe("maybeSendDigest", () => {
  it("computes the local date and hour in New York", () => {
    expect(localDateHour(AT_0830, "America/New_York")).toEqual({ date: "2026-12-26", hour: 8 });
    expect(localDateHour(AT_0700, "America/New_York")).toEqual({ date: "2026-12-26", hour: 7 });
  });

  it("doesn't send before 8:00 local", async () => {
    expect(await send(AT_0700)).toMatchObject({ sent: false, reason: "too early" });
    expect(sent).toHaveLength(0);
  });

  it("sends once per local day, quietly, linking to /digest", async () => {
    expect((await send(AT_0830)).sent).toBe(true);
    expect(sent[0]).toMatchObject({ url: "https://pm.example/digest", low: true });
    expect(sent[0]?.title).toMatch(/^Daily digest: /);
    expect(await send(new Date(AT_0830.getTime() + 60 * 60_000))).toMatchObject({ reason: "already sent" });
    expect((await send(NEXT_DAY_0830)).sent).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("concurrent checks send exactly one", async () => {
    const results = await Promise.all([send(AT_0830), send(AT_0830), send(AT_0830)]);
    expect(results.filter((r) => r.sent)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("a failed delivery releases the day so the next check retries", async () => {
    fail = true;
    expect((await send(AT_0830)).sent).toBe(false);
    fail = false;
    expect((await send(new Date(AT_0830.getTime() + 10 * 60_000))).sent).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe("GET /digest", () => {
  it("is readable with read scope", async () => {
    const r = await call("GET", "/digest", undefined, "runner");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ shipped: [], blocked: [], readyCount: 0 });
  });
});
