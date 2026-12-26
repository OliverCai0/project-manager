/** PM-55: owner alerts — conditions, once-per-episode delivery, resolution, retries and scopes. */
import { alerts, apiTokens, type Db, generateToken, runEvents, runnerEvents, runners, runs } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import { type AlertMessage, checkAlerts, ntfyNotifier } from "./services/alerts";

let db: Db;
let close: () => Promise<void>;
let api: Api;
let sent: AlertMessage[];
let failDelivery: boolean;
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
  if (failDelivery) throw new Error("ntfy down");
  sent.push(m);
};
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const check = (now = new Date()) => checkAlerts(db, { notify, baseUrl: "https://pm.example", now });

beforeEach(async () => {
  // The daily digest (PM-63) rides on /alerts/check; keep it out of these tests (hour 24 never comes).
  process.env.PM_DIGEST_HOUR = "24";
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db, getNotifier: () => notify });
  sent = [];
  failDelivery = false;
  for (const [name, principal, scopes] of [
    ["owner", "user:owner", ["admin"]],
    ["runner", "runner:mac", ["read", "write"]],
    ["alerts", "service:alerts", ["alerts"]],
  ] as const) {
    const t = generateToken();
    await db
      .insert(apiTokens)
      .values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes: [...scopes] });
    tok[name] = t.token;
  }
  expect((await call("POST", "/apps", { key: "AL", name: "Alerts" })).status).toBe(201);
});

afterEach(async () => close());

describe("alerts API scopes", () => {
  it("only the alerts scope (or admin) may trigger a check", async () => {
    expect((await call("POST", "/alerts/check", {}, "runner")).status).toBe(403);
    expect((await call("POST", "/alerts/check", {}, "alerts")).status).toBe(200);
    expect((await call("POST", "/alerts/check", {}, "owner")).status).toBe(200);
  });

  it("the alerts scope can't read or write anything else", async () => {
    expect((await call("GET", "/alerts", undefined, "alerts")).status).toBe(403);
    expect((await call("GET", "/apps", undefined, "alerts")).status).toBe(403);
    expect((await call("POST", "/apps/AL/issues", { title: "x" }, "alerts")).status).toBe(403);
    expect((await call("GET", "/alerts", undefined, "runner")).status).toBe(200);
  });

  it("requires a token", async () => {
    const res = await api.request("/api/v1/alerts/check", { method: "POST" });
    expect(res.status).toBe(401);
  });
});

describe("runner offline", () => {
  it("fires once, stays quiet while firing, then resolves once with a resolved notice", async () => {
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    expect((await check()).fired).toEqual([]);

    const r1 = await check(minutes(11));
    expect(r1.fired).toEqual(["runner-offline:mac"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: "Runner mac is offline",
      url: "https://pm.example/runners",
      resolved: false,
    });

    expect((await check(minutes(21))).fired).toEqual([]);
    expect(sent).toHaveLength(1);

    // Heartbeat comes back → resolved exactly once.
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    const r2 = await check();
    expect(r2.resolved).toEqual(["runner-offline:mac"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ title: "Resolved: Runner mac is offline", resolved: true });
    expect((await check()).resolved).toEqual([]);
    expect(sent).toHaveLength(2);

    // A new outage is a new episode.
    expect((await check(minutes(15))).fired).toEqual(["runner-offline:mac"]);
    expect(await db.select().from(alerts)).toHaveLength(2);
  });

  it("ignores runners retired for over a week", async () => {
    expect((await call("POST", "/runners/heartbeat", { name: "old" }, "runner")).status).toBe(200);
    expect((await check(minutes(8 * 24 * 60))).fired).toEqual([]);
  });

  it("concurrent checks notify once", async () => {
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    const [a, b] = await Promise.all([check(minutes(11)), check(minutes(11))]);
    expect([...a.fired, ...b.fired]).toEqual(["runner-offline:mac"]);
    expect(sent).toHaveLength(1);
  });
});

describe("runner idle while work is ready", () => {
  it("fires when an online, unpaused runner hasn't claimed for an hour and issues are ready", async () => {
    expect((await call("POST", "/apps/AL/issues", { title: "ready", state: "todo" })).status).toBe(201);
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    // Simulate a runner registered 2h ago that is still heartbeating now.
    await db
      .update(runners)
      .set({ createdAt: minutes(-120) })
      .where(eq(runners.name, "mac"));
    expect((await check()).fired).toEqual(["runner-idle:mac"]);

    // Pausing claims clears it (idle is expected while paused).
    expect((await call("PUT", "/settings/pause", { paused: true, reason: "away" })).status).toBe(200);
    expect((await check()).resolved).toEqual(["runner-idle:mac"]);
  });

  it("does not fire the idle alert when nothing is ready (that's queue-empty instead)", async () => {
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    await db
      .update(runners)
      .set({ createdAt: minutes(-120) })
      .where(eq(runners.name, "mac"));
    expect((await check()).fired).toEqual(["queue-empty"]);
  });
});

describe("queue empty (PM-64)", () => {
  const idleRunner = async (minutesAgo: number) => {
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    await db
      .update(runners)
      .set({ createdAt: minutes(-minutesAgo) })
      .where(eq(runners.name, "mac"));
  };

  it("fires once at low priority after 2h idle with nothing ready, and resolves when work is ready", async () => {
    await idleRunner(119);
    expect((await check()).fired).toEqual([]);
    await idleRunner(121);
    expect((await check()).fired).toEqual(["queue-empty"]);
    expect(sent[0]).toMatchObject({ title: "Work queue is empty", low: true, resolved: false });
    expect((await check()).fired).toEqual([]);

    expect((await call("POST", "/apps/AL/issues", { title: "new work", state: "todo" })).status).toBe(201);
    const r = await check();
    expect(r.resolved).toEqual(["queue-empty"]);
    // ...and with ready work but a 2h-idle runner, the existing idle alert takes over.
    expect(r.fired).toEqual(["runner-idle:mac"]);
    expect(sent.find((m) => m.title === "Resolved: Work queue is empty")?.low).toBe(true);
  });

  it("doesn't fire while paused or with no runner online", async () => {
    expect((await check()).fired).toEqual([]);
    await idleRunner(180);
    expect((await call("PUT", "/settings/pause", { paused: true, reason: "away" })).status).toBe(200);
    expect((await check()).fired).toEqual([]);
  });

  it("is sent quietly by ntfy (priority 2)", async () => {
    let body: Record<string, unknown> = {};
    const fake = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await ntfyNotifier("https://ntfy.sh/t", fake)({ title: "q", body: "b", resolved: false, low: true });
    expect(body.priority).toBe(2);
    await ntfyNotifier("https://ntfy.sh/t", fake)({ title: "q", body: "b", resolved: false });
    expect(body.priority).toBe(4);
  });
});

describe("production smoke (PM-64)", () => {
  const smokeEvent = async (message: string, at: Date, data: Record<string, unknown> = {}) => {
    const issue = (await call("POST", "/apps/AL/issues", { title: `merged ${message}`, state: "done" })).body;
    const [run] = await db
      .insert(runs)
      .values({
        issueId: issue.id,
        appId: (await call("GET", "/apps/AL")).body.id,
        agent: "agent:worker",
        status: "succeeded",
        leaseExpiresAt: at,
      })
      .returning({ id: runs.id });
    await db
      .insert(runEvents)
      .values({ runId: run?.id as string, type: "step", message, data, createdAt: at });
  };

  it("fires on the latest smoke failure and resolves when a later smoke passes", async () => {
    await smokeEvent("production smoke passed; issue → done", minutes(-60));
    expect((await check()).fired).toEqual([]);

    await smokeEvent("production smoke FAILED; opening revert PR", minutes(-5), {
      prUrl: "https://github.com/o/r/pull/9",
      problem: "health returned 500",
    });
    const r1 = await check();
    expect(r1.fired).toEqual(["prod-smoke-failed"]);
    expect(sent[0]?.title).toBe("Production smoke check failed");
    expect(sent[0]?.body).toContain("pull/9");
    expect(sent[0]?.body).toContain("health returned 500");
    expect(sent[0]?.low).toBe(false);

    await smokeEvent("production smoke passed; issue → done", minutes(-1));
    expect((await check()).resolved).toEqual(["prod-smoke-failed"]);
  });

  it("ignores failures older than a week", async () => {
    await smokeEvent("production smoke FAILED; opening revert PR", minutes(-8 * 24 * 60));
    expect((await check()).fired).toEqual([]);
  });
});

describe("preview provisioning failed (PM-68)", () => {
  // The heartbeat endpoint always stamps runnerEvents with the real current time, so (like
  // smokeEvent above) we insert directly to control `createdAt` independently of `check()`'s
  // simulated `now` — otherwise an artificially-advanced `now` would also make "mac" look offline.
  const previewEvent = async (message: string, at: Date) => {
    expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
    const [runner] = await db.select().from(runners).where(eq(runners.name, "mac"));
    await db
      .insert(runnerEvents)
      .values({ runnerId: runner?.id as string, type: "preview", message, createdAt: at });
  };

  it("fires once on a provisioning failure and resolves once it's no longer recent", async () => {
    await previewEvent(
      "Preview deployment errored: Resource provisioning failed (branch agent/pm-40-x) — likely the Neon free-tier branch limit",
      minutes(-5),
    );

    const r1 = await check();
    expect(r1.fired).toEqual(["preview-provisioning-failed"]);
    expect(sent[0]).toMatchObject({
      title: "Preview deployment hit the Neon branch limit",
      url: "https://pm.example/runners",
      resolved: false,
    });

    // Still firing: a second occurrence doesn't notify again.
    await previewEvent("Resource provisioning failed again", minutes(-1));
    expect((await check()).fired).toEqual([]);
    expect(sent).toHaveLength(1);

    // Old enough to no longer count as an ongoing incident → resolved. Age the existing rows
    // rather than advancing `check()`'s `now`, so "mac"'s heartbeat doesn't also go stale.
    await db
      .update(runnerEvents)
      .set({ createdAt: minutes(-25 * 60) })
      .where(eq(runnerEvents.type, "preview"));
    const r2 = await check();
    expect(r2.resolved).toEqual(["preview-provisioning-failed"]);
    expect(sent[1]).toMatchObject({ title: "Resolved: Preview deployment hit the Neon branch limit" });
  });

  it("ignores provisioning failures older than a day", async () => {
    await previewEvent("Resource provisioning failed", minutes(-25 * 60));
    expect((await check()).fired).toEqual([]);
  });
});

describe("issues that need the owner", () => {
  it("blocked issues fire and resolve when unblocked", async () => {
    const created = await call("POST", "/apps/AL/issues", { title: "stuck", state: "blocked" });
    const ref = created.body.ref;
    const r = await check();
    expect(r.fired).toEqual([`issue-blocked:${created.body.id}`]);
    expect(sent[0]).toMatchObject({
      title: `${ref} is blocked`,
      body: "stuck",
      url: `https://pm.example/issues/${ref}`,
    });

    expect((await call("PATCH", `/issues/${ref}`, { state: "todo" })).status).toBe(200);
    expect((await check()).resolved).toEqual([`issue-blocked:${created.body.id}`]);
  });

  it("needs-owner fires only for active issues", async () => {
    const active = await call("POST", "/apps/AL/issues", {
      title: "decide",
      state: "todo",
      labels: ["needs-owner"],
    });
    await call("POST", "/apps/AL/issues", { title: "later", state: "backlog", labels: ["needs-owner"] });
    const r = await check();
    expect(r.fired).toEqual([`needs-owner:${active.body.id}`]);
    expect(sent[0]?.title).toBe(`${active.body.ref} needs you`);
  });
});

describe("delivery", () => {
  it("a failed delivery is retried on the next check without a duplicate alert", async () => {
    await call("POST", "/apps/AL/issues", { title: "stuck", state: "blocked" });
    failDelivery = true;
    const r1 = await check();
    expect(r1.fired).toHaveLength(1);
    expect(r1.deliveryFailures).toBe(1);
    expect(sent).toHaveLength(0);

    failDelivery = false;
    const r2 = await check();
    expect(r2.fired).toEqual([]);
    expect(sent).toHaveLength(1);
    expect((await check()).deliveryFailures).toBe(0);
    expect(sent).toHaveLength(1);
    expect(await db.select().from(alerts)).toHaveLength(1);
  });

  it("doesn't announce resolution of an alert that was never delivered", async () => {
    const created = await call("POST", "/apps/AL/issues", { title: "stuck", state: "blocked" });
    failDelivery = true;
    await check();
    failDelivery = false;
    await call("PATCH", `/issues/${created.body.ref}`, { state: "todo" });
    expect((await check()).resolved).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

  it("the API check uses the configured notifier and reports results", async () => {
    await call("POST", "/apps/AL/issues", { title: "stuck", state: "blocked" });
    const r = await call("POST", "/alerts/check", {}, "alerts");
    expect(r.body).toMatchObject({ firing: 1, deliveryFailures: 0 });
    expect(sent).toHaveLength(1);
    const listed = await call("GET", "/alerts");
    expect(listed.body.alerts[0]).toMatchObject({ kind: "issue_blocked", status: "firing" });
  });
});

describe("ntfyNotifier", () => {
  it("publishes JSON to the server root with the topic from the URL", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await ntfyNotifier(
      "https://ntfy.sh/pm-secret-topic",
      fake,
    )({
      title: "PM-1 is blocked",
      body: "stuck",
      url: "https://pm.example/issues/PM-1",
      resolved: false,
    });
    expect(calls[0]?.url).toBe("https://ntfy.sh/");
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      topic: "pm-secret-topic",
      title: "PM-1 is blocked",
      message: "stuck",
      click: "https://pm.example/issues/PM-1",
    });
  });

  it("throws on a non-2xx response so delivery is retried", async () => {
    const fake = (async () => new Response("no", { status: 429 })) as unknown as typeof fetch;
    await expect(
      ntfyNotifier("https://ntfy.sh/t", fake)({ title: "t", body: "b", resolved: false }),
    ).rejects.toThrow("429");
  });

  it("rejects a URL without a topic", () => {
    expect(() => ntfyNotifier("https://ntfy.sh/")).toThrow();
  });
});
