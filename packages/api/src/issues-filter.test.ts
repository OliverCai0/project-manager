/**
 * GET /apps/:key/issues filtering + full-text search (PM-9).
 * One test per filter, combined filters, and `q` ranking (title above description-only).
 */
import { apiTokens, type Db, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";

let db: Db;
let close: () => Promise<void>;
let api: Api;
let token: string;

async function call(method: string, path: string, body?: unknown) {
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  return { status: res.status, body: (await res.json()) as any };
}

async function refs(query: string): Promise<string[]> {
  const res = await call("GET", `/apps/FLT/issues${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.issues.map((i: { ref: string }) => i.ref);
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  const t = generateToken();
  await db.insert(apiTokens).values({
    name: "filter",
    principal: "agent:filter",
    tokenHash: t.hash,
    prefix: t.prefix,
    scopes: ["read", "write"],
  });
  token = t.token;

  await call("POST", "/apps", { key: "FLT", name: "Filter fixtures" });
  // FLT-1 .. FLT-5: one fixture per axis, with overlap so combined filters narrow results.
  await call("POST", "/apps/FLT/issues", {
    title: "Payment gateway integration",
    description: "Wire up the charge flow",
    state: "todo",
    priority: 1,
    riskLevel: "high",
    labels: ["backend", "payments"],
    assignee: "agent:alpha",
  });
  await call("POST", "/apps/FLT/issues", {
    title: "Login button misaligned",
    description: "The payment banner pushes the login button off-screen",
    state: "in_progress",
    priority: 2,
    riskLevel: "low",
    labels: ["frontend"],
    assignee: "agent:beta",
  });
  await call("POST", "/apps/FLT/issues", {
    title: "Write refund docs",
    acceptanceCriteria: "- documents the payment refund flow",
    state: "todo",
    priority: 3,
    riskLevel: "medium",
    labels: ["docs", "backend"],
    parentRef: "FLT-1",
  });
  await call("POST", "/apps/FLT/issues", {
    title: "Cleanup dead code",
    state: "done",
    priority: 4,
    riskLevel: "low",
    labels: ["backend"],
    parentRef: "FLT-1",
    assignee: "agent:alpha",
  });
  await call("POST", "/apps/FLT/issues", {
    title: "Unrelated chore",
    description: "refund refund refund refund refund",
    state: "backlog",
    priority: 0,
    riskLevel: "low",
  });
});

afterAll(async () => {
  await close();
});

describe("GET /apps/:key/issues filters", () => {
  it("filters by a single state", async () => {
    expect(await refs("?state=in_progress")).toEqual(["FLT-2"]);
  });

  it("filters by multiple states (comma-separated and repeated)", async () => {
    expect(await refs("?state=todo,done")).toEqual(["FLT-1", "FLT-3", "FLT-4"]);
    expect(await refs("?state=todo&state=done")).toEqual(["FLT-1", "FLT-3", "FLT-4"]);
  });

  it("filters by priority", async () => {
    expect(await refs("?priority=2")).toEqual(["FLT-2"]);
    expect(await refs("?priority=0")).toEqual(["FLT-5"]);
  });

  it("filters by risk", async () => {
    expect(await refs("?risk=high")).toEqual(["FLT-1"]);
    expect(await refs("?risk=medium")).toEqual(["FLT-3"]);
  });

  it("filters by a single label", async () => {
    expect(await refs("?label=backend")).toEqual(["FLT-1", "FLT-3", "FLT-4"]);
  });

  it("ANDs repeated labels", async () => {
    expect(await refs("?label=backend&label=docs")).toEqual(["FLT-3"]);
    expect(await refs("?label=backend,docs")).toEqual(["FLT-3"]);
    expect(await refs("?label=backend&label=frontend")).toEqual([]);
  });

  it("filters by assignee", async () => {
    expect(await refs("?assignee=agent:alpha")).toEqual(["FLT-1", "FLT-4"]);
  });

  it("filters by parent (ref and UUID)", async () => {
    expect(await refs("?parent=FLT-1")).toEqual(["FLT-3", "FLT-4"]);
    const parent = (await call("GET", "/issues/FLT-1")).body;
    expect(await refs(`?parent=${parent.id}`)).toEqual(["FLT-3", "FLT-4"]);
  });

  it("rejects an unknown parent", async () => {
    const res = await call("GET", "/apps/FLT/issues?parent=FLT-999");
    expect(res.status).toBe(404);
  });

  it("searches title, description and acceptance criteria with q", async () => {
    expect(await refs("?q=gateway")).toEqual(["FLT-1"]); // title
    expect(await refs("?q=banner")).toEqual(["FLT-2"]); // description
    expect(await refs("?q=documents")).toEqual(["FLT-3"]); // acceptance criteria
    expect(await refs("?q=nonexistentword")).toEqual([]);
  });

  it("stems words and ignores case in q", async () => {
    expect(await refs("?q=INTEGRATIONS")).toEqual(["FLT-1"]);
  });

  it("ranks title matches above description-only matches", async () => {
    // FLT-5 mentions "refund" five times in its description; FLT-3 has it once in the title.
    expect(await refs("?q=refund")).toEqual(["FLT-3", "FLT-5"]);
  });

  it("combines filters (state + label + assignee + q)", async () => {
    expect(await refs("?state=todo&label=backend")).toEqual(["FLT-1", "FLT-3"]);
    expect(await refs("?state=todo&label=backend&q=payment")).toEqual(["FLT-1", "FLT-3"]);
    expect(await refs("?state=todo&label=backend&assignee=agent:alpha")).toEqual(["FLT-1"]);
    expect(await refs("?parent=FLT-1&state=done")).toEqual(["FLT-4"]);
  });

  it("rejects invalid filter values", async () => {
    expect((await call("GET", "/apps/FLT/issues?state=bogus")).status).toBe(422);
    expect((await call("GET", "/apps/FLT/issues?priority=9")).status).toBe(422);
    expect((await call("GET", "/apps/FLT/issues?risk=extreme")).status).toBe(422);
  });
});
