/**
 * CRITICAL PATH SUITE — protected. The board shows issues by state and filters via the URL (PM-6).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("board view", () => {
  test("issues land in their state column; filtering by assignee is reflected in the URL", async ({
    signedInPage: page,
  }) => {
    const who = unique("agent:board");
    const mine = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Board mine"), state: "in_review", assignee: who },
      })
    ).json();
    const other = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Board other"), state: "todo" },
      })
    ).json();

    await page.goto("/apps/E2E/board");
    await expect(page.getByRole("heading", { name: "Board" })).toBeVisible();
    await expect(
      page.getByTestId("board-column-in_review").getByTestId(`board-card-${mine.ref}`),
    ).toBeVisible();
    await expect(page.getByTestId("board-column-todo").getByTestId(`board-card-${other.ref}`)).toBeVisible();
    await expect(page.getByTestId("board-column-cancelled")).toHaveCount(0);

    await page.getByLabel("Filter assignee").fill(who);
    await page.getByLabel("Filter assignee").press("Enter");
    await expect(page).toHaveURL(new RegExp(`/apps/E2E/board\\?assignee=${encodeURIComponent(who)}`));
    await expect(page.getByTestId(`board-card-${mine.ref}`)).toBeVisible();
    await expect(page.getByTestId(`board-card-${other.ref}`)).toHaveCount(0);

    // The URL is shareable: loading it directly gives the same filtered board.
    await page.goto(`/apps/E2E/board?assignee=${encodeURIComponent(who)}`);
    await expect(page.getByTestId(`board-card-${mine.ref}`)).toBeVisible();
    await expect(page.getByTestId(`board-card-${other.ref}`)).toHaveCount(0);
  });

  test("changing state on a card moves it to the new column", async ({ signedInPage: page }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Board move"), state: "todo" },
      })
    ).json();
    await page.goto(`/apps/E2E/board?q=${encodeURIComponent(issue.title)}`);
    const card = page.getByTestId(`board-card-${issue.ref}`);
    await expect(page.getByTestId("board-column-todo").getByTestId(`board-card-${issue.ref}`)).toBeVisible();
    await card.getByLabel("Change state").selectOption("in_progress");
    await expect(
      page.getByTestId("board-column-in_progress").getByTestId(`board-card-${issue.ref}`),
    ).toBeVisible();
  });
});
