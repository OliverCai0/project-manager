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
  for (const [name, principal, scopes] of [
    ["writer", "agent:writer", ["read", "write"]],
    ["reader", "agent:reader", ["read"]],
    ["owner", "user:owner", ["read", "write", "admin"]],
    ["runner", "runner:mac", ["read", "write"]],
  ] as const) {
    const t = generateToken();
    await db.insert(apiTokens).values({
      name,
      principal,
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
        "list_docs",
        "get_doc",
        "upsert_doc",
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
    await callJson(client, "create_issue", {
      appKey: "MCPF",
      title: "Search bar",
      state: "todo",
      priority: 2,
      riskLevel: "medium",
      labels: ["ui", "search"],
      assignee: "agent:writer",
    });
    await callJson(client, "create_issue", {
      appKey: "MCPF",
      title: "Unrelated chore",
      state: "done",
      description: "mentions search twice: search",
    });
    await callJson(client, "create_issue", { appKey: "MCPF", title: "Child task", parentRef: "MCPF-1" });

    const filtered = await callJson(client, "list_issues", {
      appKey: "MCPF",
      state: ["todo"],
      priority: 2,
      risk: "medium",
      label: ["ui", "search"],
      assignee: "agent:writer",
      q: "search",
    });
    expect(filtered.map((i: { ref: string }) => i.ref)).toEqual(["MCPF-1"]);

    // q alone ranks the title match above the description-only match
    const searched = await callJson(client, "list_issues", { appKey: "MCPF", q: "search" });
    expect(searched.map((i: { ref: string }) => i.ref)).toEqual(["MCPF-1", "MCPF-2"]);

    const children = await callJson(client, "list_issues", { appKey: "MCPF", parent: "MCPF-1" });
    expect(children.map((i: { ref: string }) => i.ref)).toEqual(["MCPF-3"]);

    // labels AND together: no issue carries both ui and infra
    expect(await callJson(client, "list_issues", { appKey: "MCPF", label: ["ui", "infra"] })).toEqual([]);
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

describe("MCP document tools", () => {
  it("upserts, gets and lists docs end-to-end, attributing writes to the principal", async () => {
    const client = await connect(tokens.writer as string);

    const created = await callJson(client, "upsert_doc", {
      appKey: "MCP",
      slug: "north-star",
      title: "North star",
      kind: "north_star",
      body: "Ship it.",
      tags: ["product"],
    });
    expect(created.created).toBe(true);
    expect(created.document).toMatchObject({
      slug: "north-star",
      updatedBy: "agent:writer",
      status: "draft",
    });

    // second upsert updates in place and keeps the old body as a revision
    const updated = await callJson(client, "upsert_doc", {
      appKey: "MCP",
      slug: "north-star",
      title: "North star",
      body: "Ship it, safely.",
    });
    expect(updated.created).toBe(false);
    expect(updated.document.kind).toBe("north_star"); // omitted fields are untouched
    expect(updated.document.status).toBe("draft");

    const doc = await callJson(client, "get_doc", { appKey: "MCP", slug: "north-star" });
    expect(doc.body).toBe("Ship it, safely.");
    expect(doc.revisionCount).toBe(1);

    const docs = await callJson(client, "list_docs", { appKey: "MCP", kind: "north_star" });
    expect(docs.map((d: { slug: string }) => d.slug)).toEqual(["north-star"]);

    const missing = await client.callTool({ name: "get_doc", arguments: { appKey: "MCP", slug: "nope" } });
    expect(missing.isError).toBe(true);
    expect((missing.content as { text: string }[])[0]?.text).toContain("not_found");
    await client.close();
  });

  it("requires write scope for upsert_doc", async () => {
    const client = await connect(tokens.reader as string);
    const res = await client.callTool({
      name: "upsert_doc",
      arguments: { appKey: "MCP", slug: "x", title: "x", body: "x" },
    });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toContain("forbidden");
    await client.close();
  });

  it("agent principals cannot set status to accepted", async () => {
    const client = await connect(tokens.writer as string);
    const res = await client.callTool({
      name: "upsert_doc",
      arguments: {
        appKey: "MCP",
        slug: "agent-proposal",
        title: "Agent proposal",
        body: "An agent proposes this.",
        status: "accepted",
      },
    });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toContain(
      "Only the owner can set document status to accepted",
    );
    await client.close();
  });

  it("runner principals cannot set status to accepted either (PM-48)", async () => {
    const client = await connect(tokens.runner as string);
    const res = await client.callTool({
      name: "upsert_doc",
      arguments: {
        appKey: "MCP",
        slug: "runner-proposal",
        title: "Runner proposal",
        body: "A runner proposes this.",
        status: "accepted",
      },
    });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toContain(
      "Only the owner can set document status to accepted",
    );
    await client.close();
  });

  it("agent and runner principals cannot modify accepted documents, only the owner can", async () => {
    // First, create an accepted document as the owner
    const ownerClient = await connect(tokens.owner as string);
    await callJson(ownerClient, "upsert_doc", {
      appKey: "MCP",
      slug: "accepted-doc",
      title: "Accepted doc",
      body: "This is accepted.",
      status: "accepted",
    });
    await ownerClient.close();

    // Neither an agent nor a runner principal may modify it
    for (const name of ["writer", "runner"] as const) {
      const client = await connect(tokens[name] as string);
      const res = await client.callTool({
        name: "upsert_doc",
        arguments: {
          appKey: "MCP",
          slug: "accepted-doc",
          title: "Modified title",
          body: "Modified body",
        },
      });
      expect(res.isError).toBe(true);
      expect((res.content as { text: string }[])[0]?.text).toContain(
        "Only the owner can modify accepted documents",
      );
      await client.close();
    }

    // The owner can still modify it
    const ownerClient2 = await connect(tokens.owner as string);
    const updated = await callJson(ownerClient2, "upsert_doc", {
      appKey: "MCP",
      slug: "accepted-doc",
      title: "Accepted doc",
      body: "Edited by the owner.",
    });
    expect(updated.document.body).toBe("Edited by the owner.");
    await ownerClient2.close();
  });
});

describe("PM-56: read-only chat token", () => {
  beforeAll(async () => {
    const t = generateToken();
    await db.insert(apiTokens).values({
      name: "chat",
      principal: "agent:chat",
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: ["read"],
    });
    tokens.chat = t.token;
  });

  it("can use every read-only tool, including the PM-56 runs/runners/pause additions", async () => {
    const client = await connect(tokens.chat as string);
    expect((await callJson(client, "whoami")).id).toBe("agent:chat");
    await callJson(client, "list_issues", { appKey: "MCP" });
    await callJson(client, "list_runs", {});
    await callJson(client, "list_runners");
    expect(await callJson(client, "get_pause_state")).toMatchObject({ paused: false });
    await client.close();
  });

  it("a write attempt with the read-only chat token gets a forbidden tool result", async () => {
    const client = await connect(tokens.chat as string);
    const res = await client.callTool({
      name: "create_issue",
      arguments: { appKey: "MCP", title: "should never exist" },
    });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toContain("forbidden");
    const res2 = await client.callTool({
      name: "update_issue",
      arguments: { ref: "MCP-1", title: "renamed" },
    });
    expect(res2.isError).toBe(true);
    expect((res2.content as { text: string }[])[0]?.text).toContain("forbidden");
    await client.close();
  });

  it("a write attempt with the read-only chat token over REST gets 403", async () => {
    const res = await api.request("/api/v1/apps/MCP/issues", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.chat}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "should never exist" }),
    });
    expect(res.status).toBe(403);
    const confirmRes = await api.request(
      "/api/v1/chat/actions/00000000-0000-0000-0000-000000000000/confirm",
      {
        method: "POST",
        headers: { authorization: `Bearer ${tokens.chat}` },
      },
    );
    expect(confirmRes.status).toBe(403);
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
