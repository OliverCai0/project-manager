import { apiTokens, type Db, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";

let db: Db;
let close: () => Promise<void>;
let api: Api;
let writeToken: string;
let readToken: string;

async function call(method: string, path: string, body?: unknown, token: string | null = writeToken) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  const w = generateToken();
  const r = generateToken();
  await db.insert(apiTokens).values([
    {
      name: "w",
      principal: "agent:test-writer",
      tokenHash: w.hash,
      prefix: w.prefix,
      scopes: ["read", "write"],
    },
    { name: "r", principal: "agent:test-reader", tokenHash: r.hash, prefix: r.prefix, scopes: ["read"] },
  ]);
  writeToken = w.token;
  readToken = r.token;
});

afterAll(async () => {
  await close();
});

describe("auth", () => {
  it("health is public", async () => {
    const res = await call("GET", "/health", undefined, null);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
  it("rejects missing and bad tokens", async () => {
    expect((await call("GET", "/apps", undefined, null)).status).toBe(401);
    expect((await call("GET", "/apps", undefined, "pm_nope")).status).toBe(401);
  });
  it("enforces scopes", async () => {
    expect((await call("GET", "/apps", undefined, readToken)).status).toBe(200);
    expect((await call("POST", "/apps", { key: "RO", name: "x" }, readToken)).status).toBe(403);
  });
  it("supports session principals", async () => {
    const sessionApi = createApi({
      getDb: () => db,
      getSessionPrincipal: async () => ({ id: "user:owner", kind: "user", scopes: ["admin"] }),
    });
    const res = await sessionApi.request("/api/v1/me");
    expect(await res.json()).toMatchObject({ id: "user:owner" });
  });
});

describe("apps and issues", () => {
  it("creates an app and rejects duplicate keys", async () => {
    const res = await call("POST", "/apps", { key: "PM", name: "Project Manager" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ key: "PM", trustLevel: "L0", issueCounter: 0 });
    expect((await call("POST", "/apps", { key: "PM", name: "dup" })).status).toBe(409);
  });

  it("validates input", async () => {
    const res = await call("POST", "/apps", { key: "lower", name: "" });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("validation_error");
  });

  it("allocates sequential issue numbers and refs", async () => {
    const a = await call("POST", "/apps/PM/issues", { title: "First", state: "todo", priority: 2 });
    const b = await call("POST", "/apps/PM/issues", { title: "Second" });
    expect(a.status).toBe(201);
    expect(a.body.ref).toBe("PM-1");
    expect(b.body.ref).toBe("PM-2");
    expect(a.body.createdBy).toBe("agent:test-writer");
  });

  it("gets, filters and updates issues, recording activity", async () => {
    expect((await call("GET", "/issues/PM-1")).body.title).toBe("First");
    const todo = await call("GET", "/apps/PM/issues?state=todo");
    expect(todo.body.issues.map((i: { ref: string }) => i.ref)).toEqual(["PM-1"]);

    const upd = await call("PATCH", "/issues/PM-1", { state: "in_progress", assignee: "agent:worker-1" });
    expect(upd.status).toBe(200);
    expect(upd.body.state).toBe("in_progress");

    const act = await call("GET", "/issues/PM-1/activity");
    const types = act.body.activity.map((a: { type: string }) => a.type);
    expect(types).toEqual(["issue.created", "issue.state_changed"]);
    expect(act.body.activity[1].data.changes.state).toEqual({ from: "todo", to: "in_progress" });
  });

  it("supports sub-issues within the same app only", async () => {
    const child = await call("POST", "/apps/PM/issues", { title: "Child", parentRef: "PM-1" });
    expect(child.status).toBe(201);
    expect(child.body.parentId).toBe((await call("GET", "/issues/PM-1")).body.id);
    expect((await call("PATCH", "/issues/PM-1", { parentRef: "PM-1" })).status).toBe(400);
    const missing = await call("POST", "/apps/PM/issues", { title: "Orphan", parentRef: "PM-999" });
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toBe("Parent issue PM-999 not found");
  });

  it("lists sub-issues and reverse dependencies via services", async () => {
    const { listSubIssues, listBlocking } = await import("./services/issues");
    expect((await listSubIssues(db, "PM-1")).map((i) => i.title)).toEqual(["Child"]);
    expect(await listBlocking(db, "PM-1")).toEqual([]);
  });

  it("returns 404 for unknown issues and 400 for malformed refs", async () => {
    expect((await call("GET", "/issues/PM-999")).status).toBe(404);
    expect((await call("GET", "/issues/garbage")).status).toBe(400);
  });
});

describe("issue counts by state", () => {
  const zeroCounts = {
    backlog: 0,
    todo: 0,
    in_progress: 0,
    in_review: 0,
    blocked: 0,
    done: 0,
    cancelled: 0,
  };

  it("returns 404 for unknown apps", async () => {
    expect((await call("GET", "/apps/NOPE")).status).toBe(404);
  });

  it("returns all states as 0 for an app without issues", async () => {
    expect((await call("POST", "/apps", { key: "CNT", name: "Counts" })).status).toBe(201);
    const res = await call("GET", "/apps/CNT");
    expect(res.status).toBe(200);
    expect(res.body.issueCounts).toEqual(zeroCounts);
  });

  it("counts issues per state and tracks moves", async () => {
    await call("POST", "/apps/CNT/issues", { title: "t1", state: "todo" });
    await call("POST", "/apps/CNT/issues", { title: "t2", state: "todo" });
    await call("POST", "/apps/CNT/issues", { title: "wip", state: "in_progress" });
    await call("POST", "/apps/CNT/issues", { title: "default backlog" });
    await call("POST", "/apps/CNT/issues", { title: "shipped", state: "done" });

    const before = await call("GET", "/apps/CNT");
    expect(before.body.issueCounts).toEqual({
      ...zeroCounts,
      backlog: 1,
      todo: 2,
      in_progress: 1,
      done: 1,
    });

    expect((await call("PATCH", "/issues/CNT-1", { state: "blocked" })).status).toBe(200);
    const after = await call("GET", "/apps/CNT");
    expect(after.body.issueCounts).toEqual({
      ...zeroCounts,
      backlog: 1,
      todo: 1,
      blocked: 1,
      in_progress: 1,
      done: 1,
    });
  });
});

describe("comments", () => {
  it("adds and lists comments", async () => {
    const c = await call("POST", "/issues/PM-2/comments", { body: "Looks good" });
    expect(c.status).toBe(201);
    expect(c.body.author).toBe("agent:test-writer");
    const list = await call("GET", "/issues/PM-2/comments");
    expect(list.body.comments).toHaveLength(1);
  });
});

describe("dependencies", () => {
  it("adds dependencies and prevents self-blocks and cycles", async () => {
    const add = await call("POST", "/issues/PM-2/dependencies", { blockedByRef: "PM-1" });
    expect(add.status).toBe(201);
    expect(add.body.blockedBy.map((i: { ref: string }) => i.ref)).toEqual(["PM-1"]);

    expect((await call("POST", "/issues/PM-2/dependencies", { blockedByRef: "PM-2" })).status).toBe(400);
    // PM-1 blocked by PM-2 would close the loop PM-2 → PM-1 → PM-2
    expect((await call("POST", "/issues/PM-1/dependencies", { blockedByRef: "PM-2" })).status).toBe(409);

    const del = await call("DELETE", "/issues/PM-2/dependencies/PM-1");
    expect(del.body.blockedBy).toEqual([]);
  });
});
