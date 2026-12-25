/**
 * CRITICAL PATH SUITE — protected. The owner chats with the assistant, it proposes a structured
 * issue draft, and nothing is created until the owner clicks Create (PM-42).
 *
 * This suite can't exercise the real Mac runner + local model (no Ollama/`claude` CLI in CI), so
 * the "fake model backend" is a write-scoped `agent:` token posting the assistant's reply — the
 * exact same API call the real runner makes once it has an answer (see PM-42's acceptance
 * criteria: "E2E with a fake model backend").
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

test.describe("chat: draft proposal requires owner confirmation", () => {
  test("a proposed draft never creates an issue; clicking Create does, as user:<login>", async ({
    signedInPage: page,
  }) => {
    const agentToken = await mintAgentToken(`agent:fake-model-${Date.now()}`);

    await page.goto("/apps/E2E/chat");
    await page.getByRole("button", { name: "New thread" }).click();
    await expect(page).toHaveURL(/\/apps\/E2E\/chat\/.+/);
    const threadId = new URL(page.url()).pathname.split("/").pop();

    // The owner describes what they want from the chat panel.
    await page.getByLabel("New message").fill("I want a dark mode toggle in the nav");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("chat-message")).toHaveCount(1, { timeout: 10_000 });

    // The runner (stood in for here by a fake model backend) answers with a structured draft.
    const title = unique("Add dark mode toggle");
    const draftRes = await page.request.post(`/api/v1/chat/threads/${threadId}/messages`, {
      headers: { authorization: `Bearer ${agentToken}` },
      data: {
        role: "assistant",
        content: "Here's a draft for that.",
        draft: {
          title,
          description: "Let the owner switch themes from the nav bar.",
          acceptanceCriteria: [
            "A toggle in the nav switches the theme",
            "The choice persists across reloads",
          ],
          priority: 3,
          riskLevel: "low",
          labels: ["ui"],
          dependencies: [],
        },
      },
    });
    expect(draftRes.ok()).toBe(true);

    await page.reload();
    await expect(page.getByTestId("draft-card")).toBeVisible();
    await expect(page.getByTestId("draft-title")).toHaveText(title);
    await expect(page.getByTestId("draft-acceptance-criteria")).toContainText(
      "A toggle in the nav switches the theme",
    );

    // No issue exists yet — proposing a draft alone must never create one.
    const before = await page.request.get("/api/v1/apps/E2E/issues");
    expect((await before.json()).issues.some((i: { title: string }) => i.title === title)).toBe(false);

    // Only the owner's confirmation (clicking Create) creates it.
    await page.getByTestId("create-issue-button").click();
    await expect(page.getByTestId("draft-created")).toBeVisible();
    const issueRef = (await page.getByTestId("draft-created").getByRole("link").textContent())?.trim();
    expect(issueRef).toMatch(/^E2E-\d+$/);

    await page.goto(`/issues/${issueRef}`);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();

    // Recorded in the activity log as user:<login> — the same actor every owner write uses.
    const activity = await (await page.request.get(`/api/v1/issues/${issueRef}/activity`)).json();
    expect(activity.activity.find((a: { type: string }) => a.type === "issue.created")?.actor).toBe(
      `user:${E2E_OWNER}`,
    );

    // Clicking Create is a one-time action: the draft now shows the created issue, not a button.
    await page.goto(`/apps/E2E/chat/${threadId}`);
    await expect(page.getByTestId("draft-created")).toBeVisible();
    await expect(page.getByTestId("create-issue-button")).toHaveCount(0);
  });
});
