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

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  for (const [name, principal, scopes] of [
    ["owner", "user:owner", ["admin"]],
    ["agent", "agent:worker", ["read", "write"]],
  ] as const) {
    const t = generateToken();
    await db
      .insert(apiTokens)
      .values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes: [...scopes] });
    tok[name] = t.token;
  }
  expect((await call("POST", "/apps", { key: "ISS", name: "Issues" })).status).toBe(201);
});

afterAll(async () => close());

describe("resetting attemptCount (PM-46)", () => {
  it("lets an admin/owner reset attemptCount when unblocking an issue", async () => {
    const created = await call("POST", "/apps/ISS/issues", { title: "flaky", state: "blocked" });
    const ref = created.body.ref;
    const res = await call("PATCH", `/issues/${ref}`, { state: "todo", attemptCount: 0 }, "owner");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: "todo", attemptCount: 0 });
  });

  it("rejects a non-admin agent token trying to reset attemptCount", async () => {
    const created = await call("POST", "/apps/ISS/issues", { title: "flaky2", state: "blocked" });
    const ref = created.body.ref;
    const res = await call("PATCH", `/issues/${ref}`, { state: "todo", attemptCount: 0 }, "agent");
    expect(res.status).toBe(403);
    // the issue is untouched
    expect((await call("GET", `/issues/${ref}`)).body).toMatchObject({ state: "blocked" });
  });

  it("agent tokens may still patch other fields (attemptCount/infraCancelCount are the only admin-gated fields)", async () => {
    const created = await call("POST", "/apps/ISS/issues", { title: "normal", state: "todo" });
    const ref = created.body.ref;
    const res = await call("PATCH", `/issues/${ref}`, { priority: 2 }, "agent");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ priority: 2 });
  });
});

describe("resetting infraCancelCount (PM-51)", () => {
  it("lets an admin/owner reset infraCancelCount alongside attemptCount", async () => {
    const created = await call("POST", "/apps/ISS/issues", { title: "infra-flaky", state: "blocked" });
    const ref = created.body.ref;
    const res = await call(
      "PATCH",
      `/issues/${ref}`,
      { state: "todo", attemptCount: 0, infraCancelCount: 0 },
      "owner",
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: "todo", attemptCount: 0, infraCancelCount: 0 });
  });

  it("rejects a non-admin agent token trying to reset infraCancelCount, even alone", async () => {
    const created = await call("POST", "/apps/ISS/issues", { title: "infra-flaky2", state: "blocked" });
    const ref = created.body.ref;
    const res = await call("PATCH", `/issues/${ref}`, { infraCancelCount: 0 }, "agent");
    expect(res.status).toBe(403);
  });

  it("rejects a non-admin agent token trying to reset both counters", async () => {
    const created = await call("POST", "/apps/ISS/issues", { title: "infra-flaky3", state: "blocked" });
    const ref = created.body.ref;
    const res = await call(
      "PATCH",
      `/issues/${ref}`,
      { state: "todo", attemptCount: 0, infraCancelCount: 0 },
      "agent",
    );
    expect(res.status).toBe(403);
    expect((await call("GET", `/issues/${ref}`)).body).toMatchObject({ state: "blocked" });
  });
});
