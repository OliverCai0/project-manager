/** PM-67: approvals inbox — what's waiting on the owner, and what isn't. */
import { apiTokens, type Db, generateToken, runs } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import { describeAction } from "./services/inbox";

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

beforeEach(async () => {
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
  expect((await call("POST", "/apps", { key: "IN", name: "Inbox" })).status).toBe(201);
});
afterEach(async () => close());

const draft = {
  title: "Drafted thing",
  description: "d",
  acceptanceCriteria: ["works"],
  priority: 3,
  riskLevel: "low",
  labels: [],
  dependencies: [],
};

async function seed() {
  const thread = (await call("POST", "/apps/IN/chat/threads", {})).body;
  const withActions = await call(
    "POST",
    `/chat/threads/${thread.id}/messages`,
    {
      role: "assistant",
      content: "Here's what I'd do",
      actions: [
        { kind: "add_comment", ref: "IN-1", body: "hello" },
        { kind: "set_runner_pause", paused: true, reason: "away" },
      ],
    },
    "runner",
  );
  expect(withActions.status).toBe(201);
  const withDraft = await call(
    "POST",
    `/chat/threads/${thread.id}/messages`,
    { role: "assistant", content: "Draft", draft },
    "runner",
  );
  expect(withDraft.status).toBe(201);
  return { thread, draftMessageId: withDraft.body.id as number };
}

describe("inbox", () => {
  it("is empty with nothing pending", async () => {
    const r = await call("GET", "/inbox", undefined, "runner");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      count: 0,
      proposals: [],
      drafts: [],
      reviews: [],
      blocked: [],
      needsOwner: [],
    });
  });

  it("lists proposals, drafts, reviews, blocked and needs-owner — and drops resolved ones", async () => {
    const target = (await call("POST", "/apps/IN/issues", { title: "Target", state: "todo" })).body;
    const { thread, draftMessageId } = await seed();

    const med = (
      await call("POST", "/apps/IN/issues", { title: "Risky PR", state: "in_review", riskLevel: "medium" })
    ).body;
    const low = (
      await call("POST", "/apps/IN/issues", { title: "Low PR", state: "in_review", riskLevel: "low" })
    ).body;
    const app = (await call("GET", "/apps/IN")).body;
    for (const i of [med, low]) {
      await db.insert(runs).values({
        issueId: i.id,
        appId: app.id,
        agent: "agent:worker",
        status: "succeeded",
        leaseExpiresAt: new Date(),
        prUrl: `https://github.com/o/r/pull/${i.number}`,
      });
    }
    await call("POST", "/apps/IN/issues", { title: "Stuck", state: "blocked" });
    await call("POST", "/apps/IN/issues", { title: "Decide", state: "todo", labels: ["needs-owner"] });
    await call("POST", "/apps/IN/issues", { title: "Later", state: "backlog", labels: ["needs-owner"] });

    let inbox = (await call("GET", "/inbox")).body;
    expect(inbox.proposals.map((p: { summary: string }) => p.summary)).toEqual(
      expect.arrayContaining([`Comment on IN-1: “hello”`, "Pause the runner (away)"]),
    );
    expect(inbox.drafts).toEqual([
      expect.objectContaining({ title: "Drafted thing", messageId: draftMessageId }),
    ]);
    expect(inbox.reviews.map((r: { ref: string }) => r.ref)).toEqual([med.ref]); // low-risk merges itself
    expect(inbox.blocked.map((b: { title: string }) => b.title)).toEqual(["Stuck"]);
    expect(inbox.needsOwner.map((b: { title: string }) => b.title)).toEqual(["Decide"]);
    expect(inbox.count).toBe(2 + 1 + 1 + 1 + 1);

    // Resolve: confirm one proposal, reject the other, create the draft → all drop out.
    const [p1, p2] = inbox.proposals;
    expect((await call("POST", `/chat/actions/${p1.id}/confirm`)).status).toBe(200);
    expect((await call("POST", `/chat/actions/${p2.id}/reject`)).status).toBe(200);
    expect(
      (await call("POST", `/chat/threads/${thread.id}/messages/${draftMessageId}/create-issue`)).status,
    ).toBe(201);
    inbox = (await call("GET", "/inbox")).body;
    expect(inbox.proposals).toEqual([]);
    expect(inbox.drafts).toEqual([]);
    expect(inbox.count).toBe(3);
    expect(target.ref).toBe("IN-1");
  });
});

describe("describeAction", () => {
  it("summarizes each kind", () => {
    expect(
      describeAction({ kind: "update_issue", ref: "PM-1", fields: { state: "done", labels: ["a", "b"] } }),
    ).toBe("Update PM-1: state → done; labels → a, b");
    expect(describeAction({ kind: "reset_attempts", ref: "PM-2" })).toBe("Reset attempts on PM-2");
    expect(describeAction({ kind: "set_runner_pause", paused: false })).toBe("Resume the runner");
    expect(describeAction({ kind: "add_comment", ref: "PM-3", body: "x".repeat(200) })).toMatch(/…”$/);
  });
});
