/**
 * Issue list filtering (PM-9): state, priority, risk, label (AND), assignee, parent and
 * full-text `q` over title/description/acceptance criteria with title matches ranked first.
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
  expect(res.status).toBe(200);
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

  await call("POST", "/apps", { key: "FLT", name: "Filter test" });
  const seed = [
    {
      title: "Login page polish",
      state: "todo",
      priority: 2,
      riskLevel: "low",
      labels: ["ui"],
      assignee: "agent:alice",
      description: "Tidy the login form",
    },
    {
      title: "API rate limiting",
      state: "in_progress",
      priority: 1,
      riskLevel: "high",
      labels: ["api", "backend"],
      assignee: "agent:bob",
    },
    {
      title: "Search box in navbar",
      state: "todo",
      priority: 3,
      riskLevel: "medium",
      labels: ["ui", "search"],
      description: "Add an input to the navbar",
    },
    {
      title: "Fix flaky deploy",
      state: "done",
      priority: 0,
      riskLevel: "medium",
      labels: ["infra"],
      assignee: "agent:alice",
      acceptanceCriteria: "- the deployment pipeline is green",
    },
    {
      title: "Docs overhaul",
      state: "backlog",
      // Mentions "search" several times: still ranks below a single title match.
      description: "Improve search in the docs. Search results, search snippets, search everything.",
    },
    { title: "Login button alignment", state: "todo", parentRef: "FLT-1" },
  ];
  for (const issue of seed) {
    expect((await call("POST", "/apps/FLT/issues", issue)).status).toBe(201);
  }
});

afterAll(async () => {
  await close();
});

describe("GET /apps/:key/issues filters", () => {
  it("filters by a single state and by multiple states", async () => {
    expect(await refs("?state=in_progress")).toEqual(["FLT-2"]);
    expect(await refs("?state=in_progress,done")).toEqual(["FLT-2", "FLT-4"]);
    // repeatable form is equivalent to comma-separated
    expect(await refs("?state=in_progress&state=done")).toEqual(["FLT-2", "FLT-4"]);
  });

  it("filters by priority, including 0 (none)", async () => {
    expect(await refs("?priority=1")).toEqual(["FLT-2"]);
    expect(await refs("?priority=0")).toEqual(["FLT-6", "FLT-5", "FLT-4"]);
  });

  it("filters by risk", async () => {
    expect(await refs("?risk=high")).toEqual(["FLT-2"]);
    expect(await refs("?risk=medium")).toEqual(["FLT-3", "FLT-4"]);
  });

  it("filters by label", async () => {
    expect(await refs("?label=ui")).toEqual(["FLT-1", "FLT-3"]);
    expect(await refs("?label=backend")).toEqual(["FLT-2"]);
  });

  it("ANDs repeated labels", async () => {
    expect(await refs("?label=ui&label=search")).toEqual(["FLT-3"]);
    expect(await refs("?label=ui,search")).toEqual(["FLT-3"]);
    expect(await refs("?label=ui&label=backend")).toEqual([]);
  });

  it("filters by assignee", async () => {
    expect(await refs("?assignee=agent:alice")).toEqual(["FLT-1", "FLT-4"]);
    expect(await refs("?assignee=agent:nobody")).toEqual([]);
  });

  it("filters by parent (direct sub-issues)", async () => {
    expect(await refs("?parent=FLT-1")).toEqual(["FLT-6"]);
    expect(await refs("?parent=FLT-2")).toEqual([]);
  });

  it("rejects an unknown parent", async () => {
    const res = await call("GET", "/apps/FLT/issues?parent=FLT-999");
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("Parent issue FLT-999 not found");
  });

  it("searches title, description and acceptance criteria with q", async () => {
    expect(await refs("?q=navbar")).toEqual(["FLT-3"]); // description-only match
    expect(await refs("?q=pipeline")).toEqual(["FLT-4"]); // acceptance-criteria-only match
    expect(await refs("?q=rate%20limiting")).toEqual(["FLT-2"]); // multi-word, title
    expect(await refs("?q=zebra")).toEqual([]);
  });

  it("ranks title matches above description-only matches", async () => {
    // FLT-5's description says "search" 4×; FLT-3 says it once — in the title, so it wins.
    expect(await refs("?q=search")).toEqual(["FLT-3", "FLT-5"]);
  });

  it("combines filters (state + label + assignee + q)", async () => {
    expect(await refs("?state=todo&label=ui&q=login")).toEqual(["FLT-1"]);
    expect(await refs("?state=todo&label=ui&assignee=agent:alice")).toEqual(["FLT-1"]);
    expect(await refs("?state=done&label=ui")).toEqual([]);
  });

  it("treats empty filter params as unset", async () => {
    const all = await refs("");
    expect(await refs("?state=&priority=&risk=&label=&assignee=&parent=&q=")).toEqual(all);
  });

  it("rejects invalid filter values", async () => {
    for (const bad of ["?state=nope", "?priority=9", "?priority=abc", "?risk=wild", "?limit=0"]) {
      const res = await call("GET", `/apps/FLT/issues${bad}`);
      expect(res.status, bad).toBe(422);
      expect(res.body.error.code).toBe("validation_error");
    }
  });
});
