/** PM-38: REST CRUD for agent profiles & routing rules, and claim-time profile resolution. */
import { apiTokens, type Db, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";

let db: Db;
let close: () => Promise<void>;
let api: Api;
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

let seq = 0;
async function newApp() {
  const key = `P${++seq}X`;
  expect((await call("POST", "/apps", { key, name: key })).status).toBe(201);
  return key;
}
const issue = async (key: string, body: Record<string, unknown>) =>
  (await call("POST", `/apps/${key}/issues`, { state: "todo", ...body })).body;
const claim = (key: string) =>
  call("POST", "/runs/claim", { runnerName: "mac", appKeys: [key], agent: "agent:worker" }, "runner");

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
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
  expect((await call("POST", "/runners/heartbeat", { name: "mac" }, "runner")).status).toBe(200);
});

afterAll(async () => close());

describe("profile CRUD", () => {
  it("creates, lists, updates and deletes profiles (with activity-friendly defaults)", async () => {
    const created = await call("POST", "/profiles", { name: "turbo", model: "opus" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "turbo",
      model: "opus",
      maxAgentMinutes: 60,
      reviewerModel: null,
      extraDisallowedTools: [],
      active: true,
    });

    expect((await call("POST", "/profiles", { name: "turbo", model: "opus" })).status).toBe(409);

    const listed = await call("GET", "/profiles", undefined, "runner");
    expect(listed.status).toBe(200);
    expect(listed.body.profiles.map((p: { name: string }) => p.name)).toContain("turbo");

    const updated = await call("PATCH", "/profiles/turbo", {
      maxAgentMinutes: 120,
      extraDisallowedTools: ["Bash(forbidden:*)"],
    });
    expect(updated.body).toMatchObject({ maxAgentMinutes: 120, extraDisallowedTools: ["Bash(forbidden:*)"] });

    expect((await call("DELETE", "/profiles/turbo")).body).toEqual({ deleted: true });
    expect((await call("PATCH", "/profiles/turbo", { model: "opus" })).status).toBe(404);
  });

  it("rejects invalid input", async () => {
    expect((await call("POST", "/profiles", { name: "Bad Name", model: "opus" })).status).toBe(422);
    expect((await call("POST", "/profiles", { name: "nomodel" })).status).toBe(422);
  });

  it("requires admin scope for mutations (read scope may list)", async () => {
    expect((await call("POST", "/profiles", { name: "x1", model: "haiku" }, "runner")).status).toBe(403);
    expect((await call("PATCH", "/profiles/x1", { model: "opus" }, "runner")).status).toBe(403);
    expect((await call("DELETE", "/profiles/x1", undefined, "runner")).status).toBe(403);
    expect((await call("POST", "/profile-rules", { profile: "x1" }, "runner")).status).toBe(403);
    expect((await call("GET", "/profile-rules", undefined, "runner")).status).toBe(200);
  });
});

describe("rule CRUD", () => {
  it("creates rules referencing profiles/apps by name, appends positions, updates and deletes", async () => {
    const key = await newApp();
    await call("POST", "/profiles", { name: "rfast", model: "haiku" });
    await call("POST", "/profiles", { name: "rslow", model: "opus" });

    const r1 = await call("POST", "/profile-rules", { profile: "rfast", label: "docs", position: 10 });
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ profile: "rfast", label: "docs", riskLevel: null, appKey: null });

    const r2 = await call("POST", "/profile-rules", { profile: "rslow", riskLevel: "high", appKey: key });
    expect(r2.body).toMatchObject({ profile: "rslow", riskLevel: "high", appKey: key });
    expect(r2.body.position).toBeGreaterThan(r1.body.position); // appended after existing rules

    expect((await call("POST", "/profile-rules", { profile: "ghost" })).status).toBe(404);
    expect((await call("POST", "/profile-rules", { profile: "rfast", appKey: "NOPE" })).status).toBe(404);

    const moved = await call("PATCH", `/profile-rules/${r2.body.id}`, {
      position: 0,
      profile: "rfast",
      appKey: null,
    });
    expect(moved.body).toMatchObject({ position: 0, profile: "rfast", appKey: null });

    const rules = await call("GET", "/profile-rules");
    expect(rules.body.rules[0].id).toBe(r2.body.id); // ordered by position

    expect((await call("DELETE", `/profile-rules/${r1.body.id}`)).body).toEqual({ deleted: true });
    expect((await call("DELETE", `/profile-rules/${r1.body.id}`)).status).toBe(404);
    expect((await call("DELETE", "/profile-rules/not-a-uuid")).status).toBe(404);
    // deleting a profile cascades its rules away
    await call("DELETE", "/profiles/rfast");
    const after = await call("GET", "/profile-rules");
    expect(after.body.rules.find((r: { id: string }) => r.id === r2.body.id)).toBeUndefined();
    await call("DELETE", "/profiles/rslow"); // keep later claim tests free of leftovers
  });
});

describe("claim-time resolution", () => {
  it("claim returns the built-in small profile for low-risk size:small issues and records it on the run", async () => {
    const key = await newApp();
    await issue(key, { title: "tiny docs fix", labels: ["size:small"], riskLevel: "low" });
    const res = await claim(key);
    expect(res.status).toBe(200);
    expect(res.body.profile).toMatchObject({ name: "small", model: "haiku", maxAgentMinutes: 30 });
    expect(res.body.run).toMatchObject({ profile: "small", model: "haiku" });

    // the run record (and run list) show which model/profile was used
    const run = await call("GET", `/runs/${res.body.run.id}`, undefined, "runner");
    expect(run.body).toMatchObject({ profile: "small", model: "haiku" });
    const list = await call("GET", `/runs?issue=${res.body.issue.ref}`, undefined, "runner");
    expect(list.body.runs[0]).toMatchObject({ profile: "small", model: "haiku" });

    const activity = await call("GET", `/issues/${res.body.issue.ref}/activity`);
    expect(
      activity.body.activity.find((a: { type: string }) => a.type === "run.claimed")?.data,
    ).toMatchObject({ profile: "small", model: "haiku" });
  });

  it("high-risk issues route to the strongest model; configured rules win over built-ins", async () => {
    const key = await newApp();
    await issue(key, { title: "risky", riskLevel: "high" });
    expect((await claim(key)).body.profile).toMatchObject({ name: "strong", model: "opus" });

    await call("POST", "/profiles", { name: "cheap", model: "haiku", maxAgentMinutes: 5 });
    await call("POST", "/profile-rules", { profile: "cheap", appKey: key });
    await issue(key, { title: "risky 2", riskLevel: "high", labels: ["model:cheap"] });
    expect((await claim(key)).body.profile).toMatchObject({ name: "cheap", model: "haiku" });

    await issue(key, { title: "routed by app rule" });
    expect((await claim(key)).body.profile).toMatchObject({ name: "cheap" });
  });

  it("model:<literal> label overrides the model and is recorded on the run", async () => {
    const key = await newApp();
    await issue(key, { title: "pin the model", labels: ["model:claude-opus-4-8"] });
    const res = await claim(key);
    expect(res.body.profile).toMatchObject({ name: "default", model: "claude-opus-4-8" });
    expect(res.body.run).toMatchObject({ profile: "default", model: "claude-opus-4-8" });
  });
});
