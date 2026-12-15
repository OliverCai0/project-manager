import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { apiTokens, type Db, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";

let db: Db;
let close: () => Promise<void>;
let api: Api;
const tokens: Record<string, string> = {};

async function connect(token: string | null) {
  const client = new Client({ name: "test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/api/v1/mcp"), {
    requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
    fetch: async (input, init) => api.request(input.toString(), init as RequestInit),
  });
  await client.connect(transport);
  return client;
}

// biome-ignore lint/suspicious/noExplicitAny: test helper
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0]?.text ?? "";
  if (res.isError) throw new Error(text);
  return JSON.parse(text);
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  for (const [name, scopes] of [
    ["writer", ["read", "write"]],
    ["reader", ["read"]],
  ] as const) {
    const t = generateToken();
    await db.insert(apiTokens).values({
      name,
      principal: `agent:${name}`,
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: [...scopes],
    });
    tokens[name] = t.token;
  }
});

afterAll(async () => {
  await close();
});

describe("MCP server", () => {
  it("rejects unauthenticated connections", async () => {
    await expect(connect(null)).rejects.toThrow();
  });

  it("lists tools with instructions", async () => {
    const client = await connect(tokens.writer as string);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "whoami",
        "list_apps",
        "create_app",
        "list_issues",
        "next_issues",
        "get_issue",
        "create_issue",
        "update_issue",
        "add_comment",
        "add_dependency",
        "remove_dependency",
        "get_issue_activity",
      ]),
    );
    expect(client.getInstructions()).toContain("next_issues");
    await client.close();
  });

  it("runs the agent loop end-to-end", async () => {
    const client = await connect(tokens.writer as string);
    expect((await callJson(client, "whoami")).id).toBe("agent:writer");

    await callJson(client, "create_app", { key: "MCP", name: "MCP test" });
    const a = await callJson(client, "create_issue", {
      appKey: "MCP",
      title: "Foundation",
      state: "todo",
      priority: 2,
    });
    const b = await callJson(client, "create_issue", {
      appKey: "MCP",
      title: "Built on foundation",
      state: "todo",
      priority: 1,
      acceptanceCriteria: "- works",
    });
    expect([a.ref, b.ref]).toEqual(["MCP-1", "MCP-2"]);

    await callJson(client, "add_dependency", { ref: "MCP-2", blockedByRef: "MCP-1" });

    // MCP-2 is higher priority but blocked → only MCP-1 is ready
    let ready = await callJson(client, "next_issues", { appKey: "MCP" });
    expect(ready.map((i: { ref: string }) => i.ref)).toEqual(["MCP-1"]);

    await callJson(client, "update_issue", { ref: "MCP-1", state: "in_progress", assignee: "agent:writer" });
    await callJson(client, "add_comment", { ref: "MCP-1", body: "PR: #1, tests pass" });
    await callJson(client, "update_issue", { ref: "MCP-1", state: "done" });

    ready = await callJson(client, "next_issues", { appKey: "MCP" });
    expect(ready.map((i: { ref: string }) => i.ref)).toEqual(["MCP-2"]);

    const detail = await callJson(client, "get_issue", { ref: "MCP-1" });
    expect(detail.comments).toHaveLength(1);
    expect(detail.state).toBe("done");

    const activity = await callJson(client, "get_issue_activity", { ref: "MCP-1" });
    expect(activity.every((e: { actor: string }) => e.actor === "agent:writer")).toBe(true);
    await client.close();
  });

  it("list_issues accepts the full filter set", async () => {
    const client = await connect(tokens.writer as string);
    await callJson(client, "create_app", { key: "MCPF", name: "MCP filter test" });
    const parent = await callJson(client, "create_issue", {
      appKey: "MCPF",
      title: "Search harness epic",
      description: "Covers the whole harness",
      state: "todo",
      priority: 1,
      riskLevel: "high",
      labels: ["search", "backend"],
      assignee: "agent:writer",
    });
    await callJson(client, "create_issue", {
      appKey: "MCPF",
      title: "Harness child",
      description: "Mentions search twice: search search",
      state: "in_progress",
      priority: 2,
      riskLevel: "low",
      labels: ["search"],
      parentRef: parent.ref,
    });

    const byRefs = async (args: Record<string, unknown>) =>
      (await callJson(client, "list_issues", { appKey: "MCPF", ...args })).map((i: { ref: string }) => i.ref);

    expect(await byRefs({ state: ["todo"] })).toEqual(["MCPF-1"]);
    expect(await byRefs({ priority: 2 })).toEqual(["MCPF-2"]);
    expect(await byRefs({ risk: "high" })).toEqual(["MCPF-1"]);
    expect(await byRefs({ label: ["search", "backend"] })).toEqual(["MCPF-1"]);
    expect(await byRefs({ assignee: "agent:writer" })).toEqual(["MCPF-1"]);
    expect(await byRefs({ parent: parent.ref })).toEqual(["MCPF-2"]);
    // q ranks the title match above the description-only match
    expect(await byRefs({ q: "search" })).toEqual(["MCPF-1", "MCPF-2"]);
    expect(await byRefs({ state: ["in_progress"], label: ["search"], q: "harness" })).toEqual(["MCPF-2"]);
    await client.close();
  });

  it("returns tool errors instead of crashing", async () => {
    const client = await connect(tokens.writer as string);
    const res = await client.callTool({ name: "get_issue", arguments: { ref: "MCP-999" } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toContain("not_found");
    await client.close();
  });

  it("enforces scopes per tool", async () => {
    const client = await connect(tokens.reader as string);
    expect((await callJson(client, "list_apps")).length).toBeGreaterThan(0);
    const res = await client.callTool({ name: "create_issue", arguments: { appKey: "MCP", title: "nope" } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toContain("forbidden");
    await client.close();
  });
});

describe("REST ready endpoint", () => {
  it("matches next_issues", async () => {
    const res = await api.request("/api/v1/apps/MCP/issues/ready", {
      headers: { authorization: `Bearer ${tokens.reader}` },
    });
    const body = (await res.json()) as { issues: { ref: string }[] };
    expect(body.issues.map((i) => i.ref)).toEqual(["MCP-2"]);
  });
});
