/**
 * CRITICAL PATH SUITE — protected. The owner uses the site from a phone for a week (PM-58): the
 * core flows work and no page triggers horizontal scrolling at an iPhone 14 viewport (390px wide).
 */
import { devices, type Page } from "@playwright/test";
import pg from "pg";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

// Override just the viewport/UA for this file; the suite otherwise runs on the chromium project.
// iPhone 14 viewport/touch/UA emulated in Chromium — CI installs only Chromium, and the device
// preset's defaultBrowserType would otherwise launch WebKit.
const { defaultBrowserType: _webkit, ...iPhone14 } = devices["iPhone 14"];
test.use(iPhone14);

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Inserts a finished run directly rather than driving the real claim flow: `claimRun` picks *any*
 * claimable issue across the whole app, which isn't deterministic under `fullyParallel` when other
 * specs are creating their own `todo` issues concurrently.
 */
async function seedRun(issueId: string): Promise<string> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      `insert into runs (issue_id, app_id, agent, status, attempt, lease_expires_at, started_at, finished_at, summary)
       select id, app_id, 'agent:mobile-tester', 'succeeded', 1, now() + interval '1 hour', now(), now(),
              'Verified the mobile layout renders.'
       from issues where id = $1
       returning id`,
      [issueId],
    );
    const runId = rows[0].id as string;
    await client.query("insert into run_events (run_id, type, message) values ($1, $2, $3)", [
      runId,
      "progress",
      "Ran the validation ladder.",
    ]);
    return runId;
  } finally {
    await client.end();
  }
}

async function assertNoHorizontalScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, "document must not be wider than the viewport").toBeLessThanOrEqual(clientWidth);
}

test.describe("mobile layout at iPhone 14 width (390px)", () => {
  test("core flows work and no page scrolls horizontally", async ({ signedInPage: page }) => {
    expect(page.viewportSize()?.width).toBe(390);

    // ---- issues list ----
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Mobile flow issue"), state: "todo" },
      })
    ).json();

    await page.goto("/");
    await assertNoHorizontalScroll(page);

    // ---- open the issue ----
    await page.getByRole("link", { name: issue.title }).click();
    await expect(page).toHaveURL(new RegExp(`/issues/${issue.ref}$`));
    await expect(page.getByRole("heading", { name: issue.title })).toBeVisible();
    await assertNoHorizontalScroll(page);

    // ---- change state ----
    await page.getByLabel("Change state").selectOption("in_review");
    await expect(page.getByTestId("issue-state")).toHaveText("in review");

    // ---- comment ----
    await page.getByLabel("New comment").fill("Looks good from my phone");
    await page.getByRole("button", { name: "Comment" }).click();
    await expect(page.getByTestId("comment")).toContainText("Looks good from my phone");
    await assertNoHorizontalScroll(page);

    // ---- runs: a readable timeline ----
    const runId = await seedRun(issue.id);
    await page.goto(`/runs/${runId}`);
    await expect(page.getByTestId("run-status")).toHaveText("succeeded");
    await expect(page.getByTestId("run-events")).toContainText("Ran the validation ladder.");
    await assertNoHorizontalScroll(page);

    // ---- chat: send a message ----
    await page.goto("/apps/E2E/chat");
    await assertNoHorizontalScroll(page);
    await page.getByRole("button", { name: "New thread" }).click();
    await expect(page).toHaveURL(/\/apps\/E2E\/chat\/.+/);
    await page.getByLabel("New message").fill("Ship it from mobile");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("chat-message")).toHaveCount(1, { timeout: 10_000 });
    await assertNoHorizontalScroll(page);

    // ---- pause (and resume) runner claims ----
    await page.goto("/runners");
    await assertNoHorizontalScroll(page);
    await page.getByRole("button", { name: "Pause claims" }).click();
    await expect(page.getByTestId("pause-status")).toHaveText("Paused");
    await assertNoHorizontalScroll(page);
    // Leave claims active for the rest of the shared suite.
    await page.getByRole("button", { name: "Resume claims" }).click();
    await expect(page.getByTestId("pause-status")).toHaveText("Active");
  });
});
