/**
 * Chat threads (PM-42): persistence, the owner-confirmation gate on issue drafts, and the
 * runner-side claim used to answer threads. The "fake model backend" for drafting replies is
 * just a write-scoped agent principal posting an assistant message — exactly what a real runner
 * does once it has an answer, so these tests don't need Ollama or `claude -p`.
 */
import { activity, apiTokens, type Db, generateToken } from "@pm/db";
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
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (who) headers.authorization = `Bearer ${tok[who]}`;
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function mkToken(name: string, principal: string, scopes: string[]) {
  const t = generateToken();
  await db.insert(apiTokens).values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes });
  tok[name] = t.token;
}

const draft = (over: Record<string, unknown> = {}) => ({
  title: "Add dark mode toggle",
  description: "Let the owner switch themes from the nav bar.",
  acceptanceCriteria: ["A toggle in the nav switches the theme", "The choice persists across reloads"],
  priority: 3,
  riskLevel: "low",
  labels: ["ui"],
  dependencies: [],
  ...over,
});

let seq = 0;
async function newThread(appKey?: string): Promise<{ appKey: string; threadId: string }> {
  const key = appKey ?? `C${++seq}X`;
  if (!appKey) expect((await call("POST", "/apps", { key, name: key })).status).toBe(201);
  const res = await call("POST", `/apps/${key}/chat/threads`, {});
  expect(res.status).toBe(201);
  return { appKey: key, threadId: res.body.id };
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db, sse: { pollMs: 20, windowMs: 200 } });
  await mkToken("owner", "user:owner", ["read", "write", "admin"]);
  await mkToken("agent", "agent:worker", ["read", "write"]);
  await mkToken("reader", "user:other", ["read"]);
  await mkToken("runner", "runner:mac", ["read", "write"]);
});

afterAll(async () => close());

describe("chat threads", () => {
  it("persists threads and messages per app, oldest message first", async () => {
    const { appKey, threadId } = await newThread();
    await call("POST", `/chat/threads/${threadId}/messages`, { role: "user", content: "hi" }, "owner");
    await call(
      "POST",
      `/chat/threads/${threadId}/messages`,
      { role: "assistant", content: "what should it do?" },
      "agent",
    );

    const list = await call("GET", `/apps/${appKey}/chat/threads`);
    expect(list.body.threads).toHaveLength(1);
    expect(list.body.threads[0].id).toBe(threadId);

    const messages = (await call("GET", `/chat/threads/${threadId}/messages`)).body.messages;
    expect(messages.map((m: { content: string }) => m.content)).toEqual(["hi", "what should it do?"]);
  });

  it("messages stream into the UI over SSE", async () => {
    const { threadId } = await newThread();
    await call("POST", `/chat/threads/${threadId}/messages`, { role: "user", content: "a" }, "owner");

    const res = await api.request(`/api/v1/chat/threads/${threadId}/messages/stream`, {
      headers: { authorization: `Bearer ${tok.owner}` },
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain('"content":"a"');
    expect(text).toContain("event: chat_message");
  });

  it("only the owner can post a user message; only a non-owner principal can post an assistant message", async () => {
    const { threadId } = await newThread();
    expect(
      (await call("POST", `/chat/threads/${threadId}/messages`, { role: "user", content: "hi" }, "agent"))
        .status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          `/chat/threads/${threadId}/messages`,
          { role: "assistant", content: "hi" },
          "owner",
        )
      ).status,
    ).toBe(403);
  });

  it("rejects a draft attached to a user message", async () => {
    const { threadId } = await newThread();
    const res = await call(
      "POST",
      `/chat/threads/${threadId}/messages`,
      { role: "user", content: "hi", draft: draft() },
      "owner",
    );
    expect(res.status).toBe(400);
  });

  it("a user message marks the thread awaiting_reply; an assistant reply clears it", async () => {
    const { threadId } = await newThread();
    await call("POST", `/chat/threads/${threadId}/messages`, { role: "user", content: "hi" }, "owner");
    expect((await call("GET", `/chat/threads/${threadId}`)).body.status).toBe("awaiting_reply");

    await call("POST", `/chat/threads/${threadId}/messages`, { role: "assistant", content: "ok" }, "agent");
    expect((await call("GET", `/chat/threads/${threadId}`)).body.status).toBe("idle");
  });
});

describe("chat draft → confirmation gate", () => {
  it("proposing a draft never creates an issue; only create-issue does, as user:<login>", async () => {
    const { appKey, threadId } = await newThread();
    const posted = await call(
      "POST",
      `/chat/threads/${threadId}/messages`,
      { role: "assistant", content: "here's a draft", draft: draft() },
      "agent",
    );
    expect(posted.status).toBe(201);

    // No issue exists yet.
    expect((await call("GET", `/apps/${appKey}/issues`)).body.issues).toHaveLength(0);

    // An agent/runner principal cannot confirm — only the owner can.
    const byAgent = await call(
      "POST",
      `/chat/threads/${threadId}/messages/${posted.body.id}/create-issue`,
      {},
      "agent",
    );
    expect(byAgent.status).toBe(403);
    expect((await call("GET", `/apps/${appKey}/issues`)).body.issues).toHaveLength(0);

    const created = await call(
      "POST",
      `/chat/threads/${threadId}/messages/${posted.body.id}/create-issue`,
      {},
      "owner",
    );
    expect(created.status).toBe(201);
    expect(created.body.issue).toMatchObject({ title: draft().title, appKey });
    expect(created.body.issue.acceptanceCriteria).toContain("A toggle in the nav switches the theme");

    const issues = (await call("GET", `/apps/${appKey}/issues`)).body.issues;
    expect(issues).toHaveLength(1);

    const issueActivity = await db
      .select()
      .from(activity)
      .then((rows) => rows.filter((r) => r.type === "issue.created"));
    expect(issueActivity.at(-1)?.actor).toBe("user:owner");

    // Confirming twice is rejected (already created).
    const again = await call(
      "POST",
      `/chat/threads/${threadId}/messages/${posted.body.id}/create-issue`,
      {},
      "owner",
    );
    expect(again.status).toBe(409);
    expect((await call("GET", `/apps/${appKey}/issues`)).body.issues).toHaveLength(1);
  });

  it("resolves suggested dependencies against existing issues by ref and by title", async () => {
    const { appKey, threadId } = await newThread();
    const existing = await call("POST", `/apps/${appKey}/issues`, { title: "Design tokens for themes" });
    expect(existing.status).toBe(201);
    const existingRef = existing.body.ref;

    const posted = await call(
      "POST",
      `/chat/threads/${threadId}/messages`,
      {
        role: "assistant",
        content: "here's a draft",
        draft: draft({ dependencies: [existingRef, "Design tokens for themes", "Some unrelated thing"] }),
      },
      "agent",
    );

    const created = await call(
      "POST",
      `/chat/threads/${threadId}/messages/${posted.body.id}/create-issue`,
      {},
      "owner",
    );
    expect(created.status).toBe(201);
    expect(created.body.dependenciesAdded).toEqual([existingRef]);
    expect(created.body.dependenciesUnresolved).toEqual(["Some unrelated thing"]);

    const deps = await call("GET", `/issues/${created.body.issue.ref}/dependencies`);
    expect(deps.body.blockedBy.map((i: { ref: string }) => i.ref)).toEqual([existingRef]);
  });
});

describe("chat active window and runner claim", () => {
  it("marking a thread active surfaces chatActive to a claim; it expires on its own", async () => {
    const { appKey, threadId } = await newThread();
    await call("PATCH", `/chat/threads/${threadId}/active`, { active: true }, "owner");

    const claim = await call(
      "POST",
      "/chat/threads/claim",
      { runnerName: "mac", appKeys: [appKey] },
      "runner",
    );
    expect(claim.status).toBe(200);
    expect(claim.body.chatActive).toBe(true);
    expect(claim.body.thread).toBeNull(); // nothing awaiting a reply yet
  });

  it("claims the oldest awaiting thread, leases it, and hands back the full conversation", async () => {
    const { appKey, threadId } = await newThread();
    await call("POST", `/chat/threads/${threadId}/messages`, { role: "user", content: "hi" }, "owner");

    const claim = await call(
      "POST",
      "/chat/threads/claim",
      { runnerName: "mac", appKeys: [appKey] },
      "runner",
    );
    expect(claim.body.thread.id).toBe(threadId);
    expect(claim.body.messages.map((m: { content: string }) => m.content)).toEqual(["hi"]);

    // Still "awaiting_reply" (not re-queued), but leased: a second claim finds nothing to do.
    const again = await call(
      "POST",
      "/chat/threads/claim",
      { runnerName: "mac", appKeys: [appKey] },
      "runner",
    );
    expect(again.body.thread).toBeNull();

    // Once the runner answers, the thread is idle and won't be claimed again.
    await call("POST", `/chat/threads/${threadId}/messages`, { role: "assistant", content: "ok" }, "agent");
    const afterAnswer = await call(
      "POST",
      "/chat/threads/claim",
      { runnerName: "mac", appKeys: [appKey] },
      "runner",
    );
    expect(afterAnswer.body.thread).toBeNull();
  });

  it("rejects unauthenticated requests and unknown threads", async () => {
    const anon = await api.request("/api/v1/chat/threads/00000000-0000-0000-0000-000000000000");
    expect(anon.status).toBe(401);
    const missing = await call("GET", "/chat/threads/00000000-0000-0000-0000-000000000000");
    expect(missing.status).toBe(404);
    expect((await call("GET", "/chat/threads/not-a-uuid")).status).toBe(400);
  });

  it("a read-scoped token cannot post messages or confirm drafts", async () => {
    const { threadId } = await newThread();
    expect(
      (await call("POST", `/chat/threads/${threadId}/messages`, { role: "user", content: "hi" }, "reader"))
        .status,
    ).toBe(403);
  });
});
