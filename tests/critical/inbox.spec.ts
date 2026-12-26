/**
 * CRITICAL PATH SUITE — protected. The approvals inbox lists what waits on the owner and confirms
 * a chat proposal in one tap, exactly once (PM-67).
 */
import pg from "pg";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Seeds an assistant message proposing a comment on `ref` (as the runner would), directly in the
 * DB: assistant messages must come from a non-user principal, which the signed-in page isn't.
 */
async function seedProposal(ref: string, body: string): Promise<string> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows: app } = await client.query("select id from apps where key = 'E2E'");
    const { rows: thread } = await client.query(
      "insert into chat_threads (app_id, created_by) values ($1, 'user:e2e') returning id",
      [app[0].id],
    );
    const { rows: msg } = await client.query(
      "insert into chat_messages (thread_id, role, content, created_by) values ($1, 'assistant', 'proposal', 'runner:e2e') returning id",
      [thread[0].id],
    );
    const { rows: action } = await client.query(
      "insert into chat_actions (thread_id, message_id, action, created_by) values ($1, $2, $3, 'runner:e2e') returning id",
      [thread[0].id, msg[0].id, JSON.stringify({ kind: "add_comment", ref, body })],
    );
    return action[0].id as string;
  } finally {
    await client.end();
  }
}

test.describe("approvals inbox", () => {
  test("renders, shows a pending proposal with the nav badge, and confirms it once", async ({
    signedInPage: page,
  }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Inbox target"), state: "todo" },
      })
    ).json();
    const body = unique("Comment from the inbox");
    const actionId = await seedProposal(issue.ref, body);

    await page.goto("/");
    await expect(page.getByTestId("nav-inbox")).toContainText(/Inbox\s*\d+/);

    await page.goto("/inbox");
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    const row = page.getByTestId(`inbox-proposal-${actionId}`);
    await expect(row).toContainText(`Comment on ${issue.ref}`);
    await row.getByRole("button", { name: "Confirm" }).click();
    await expect(row).toHaveCount(0);

    const comments = await (await page.request.get(`/api/v1/issues/${issue.ref}/comments`)).json();
    const matching = (comments.comments as { body: string }[]).filter((c) => c.body === body);
    expect(matching).toHaveLength(1);
  });
});
