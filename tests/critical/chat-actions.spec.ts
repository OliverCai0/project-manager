/**
 * CRITICAL PATH SUITE — protected. Chat that can act (PM-56): the assistant answers with live
 * issue data and proposes a structured action; nothing changes until the owner confirms it.
 *
 * This suite can't exercise the real Mac runner + `claude -p` (no CLI/MCP in CI), so the "fake
 * model backend" is a write-scoped `agent:` token posting the assistant's reply — the exact same
 * API call the real runner makes once `claude -p` (connected to the PM MCP server) has answered.
 * The reply's content is built from a live lookup of the issue just created, standing in for the
 * tool-using transcript (`get_issue` via MCP) the real invocation would have produced.
 */
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { E2E_OWNER } from "./auth";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function mintAgentToken(principal: string): Promise<string> {
  const token = `pm_${randomBytes(32).toString("base64url")}`;
  const hash = createHash("sha256").update(token).digest("hex");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      "insert into api_tokens (name, principal, token_hash, prefix, scopes) values ($1, $2, $3, $4, $5)",
      [`e2e-${principal}-${Date.now()}`, principal, hash, token.slice(0, 10), ["read", "write"]],
    );
  } finally {
    await client.end();
  }
  return token;
}

test.describe("chat that can act: live data + confirmable proposed actions", () => {
  test("reply references live issue data; the proposed action card doesn't change anything until Confirm, then executes once, attributed to user:<login>", async ({
    signedInPage: page,
  }) => {
    const agentToken = await mintAgentToken(`agent:fake-model-${Date.now()}`);

    const title = unique("Flaky upload button");
    const issueRes = await page.request.post("/api/v1/apps/E2E/issues", {
      headers: { authorization: `Bearer ${agentToken}` },
      data: { title, priority: 4 },
    });
    expect(issueRes.ok()).toBe(true);
    const ref = (await issueRes.json()).ref as string;

    await page.goto("/apps/E2E/chat");
    await page.getByRole("button", { name: "New thread" }).click();
    await expect(page).toHaveURL(/\/apps\/E2E\/chat\/.+/);
    const threadId = new URL(page.url()).pathname.split("/").pop();

    await page.getByLabel("New message").fill(`what's the priority on ${ref}?`);
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("chat-message")).toHaveCount(1, { timeout: 10_000 });

    // Stand-in for `claude -p` having just looked `ref` up live via the PM MCP `get_issue` tool
    // and proposing a bump to priority 1, for the owner to confirm.
    const replyRes = await page.request.post(`/api/v1/chat/threads/${threadId}/messages`, {
      headers: { authorization: `Bearer ${agentToken}` },
      data: {
        role: "assistant",
        content: `${ref} ("${title}") is currently priority 4 (low). Want me to bump it to urgent?`,
        actions: [{ kind: "update_issue", ref, fields: { priority: 1 } }],
      },
    });
    expect(replyRes.ok()).toBe(true);

    await page.reload();
    await expect(page.getByTestId("chat-message").last()).toContainText(title);
    await expect(page.getByTestId("action-card")).toBeVisible();
    await expect(page.getByTestId("action-title")).toContainText(ref);

    // Nothing changes until Confirm.
    expect((await (await page.request.get(`/api/v1/issues/${ref}`)).json()).priority).toBe(4);

    await page.getByTestId("confirm-action-button").click();
    await expect(page.getByTestId("action-executed")).toBeVisible();
    expect((await (await page.request.get(`/api/v1/issues/${ref}`)).json()).priority).toBe(1);

    const activity = await (await page.request.get(`/api/v1/issues/${ref}/activity`)).json();
    expect(activity.activity.find((a: { type: string }) => a.type === "issue.updated")?.actor).toBe(
      `user:${E2E_OWNER}`,
    );

    // Confirming is a one-time action: the card now shows "Done", not the Confirm/Reject buttons.
    await page.reload();
    await expect(page.getByTestId("action-executed")).toBeVisible();
    await expect(page.getByTestId("confirm-action-button")).toHaveCount(0);
  });

  test("rejecting a proposed action leaves data unchanged", async ({ signedInPage: page }) => {
    const agentToken = await mintAgentToken(`agent:fake-model-${Date.now()}`);
    const title = unique("Reject me");
    const issueRes = await page.request.post("/api/v1/apps/E2E/issues", {
      headers: { authorization: `Bearer ${agentToken}` },
      data: { title, priority: 4 },
    });
    const ref = (await issueRes.json()).ref as string;

    await page.goto("/apps/E2E/chat");
    await page.getByRole("button", { name: "New thread" }).click();
    await expect(page).toHaveURL(/\/apps\/E2E\/chat\/.+/);
    const threadId = new URL(page.url()).pathname.split("/").pop();

    await page.getByLabel("New message").fill(`bump ${ref} please`);
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("chat-message")).toHaveCount(1, { timeout: 10_000 });

    await page.request.post(`/api/v1/chat/threads/${threadId}/messages`, {
      headers: { authorization: `Bearer ${agentToken}` },
      data: {
        role: "assistant",
        content: `Sure — bump ${ref} to urgent?`,
        actions: [{ kind: "update_issue", ref, fields: { priority: 1 } }],
      },
    });

    await page.reload();
    await expect(page.getByTestId("action-card")).toBeVisible();
    await page.getByTestId("reject-action-button").click();
    await expect(page.getByTestId("action-rejected")).toBeVisible();

    expect((await (await page.request.get(`/api/v1/issues/${ref}`)).json()).priority).toBe(4);
  });
});
