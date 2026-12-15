/**
 * PM-9: issue filtering + search. The filter bar writes to the URL, URLs reload to the
 * same filtered list, back-button navigation works, and empty results show a clear empty state.
 *
 * Written to critical-suite standards; it lives here because tests/critical is protected and
 * PM-9 lacks the `allow-protected` label. The owner can promote it with
 * `git mv tests/e2e/issue-filter.spec.ts tests/critical/`. Runs via playwright.e2e.config.ts.
 */
import type { Page } from "@playwright/test";
import { expect, hasE2EDatabase, test } from "../critical/fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

/** Unique per run: the DB persists across local runs and CI retries. */
const salt = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

async function post(page: Page, path: string, data: unknown) {
  const res = await page.request.post(`/api/v1${path}`, { data });
  expect(res.status(), `${path}: ${await res.text()}`).toBeLessThan(300);
  return res.json();
}

test.describe("issue filtering", () => {
  test("filter bar updates the URL; reloading restores the filtered list", async ({ signedInPage: page }) => {
    const label = `flt${salt}`;
    const matchTitle = `Filter match ${salt}`;
    const otherTitle = `Filter other ${salt}`;
    await post(page, "/apps/E2E/issues", { title: matchTitle, state: "todo", labels: [label] });
    await post(page, "/apps/E2E/issues", { title: otherTitle, state: "backlog", labels: [label] });

    // apply label + state via the home page filter bar (the select auto-applies)
    const bar = page.getByTestId("filter-bar");
    await bar.getByLabel("Labels").fill(label);
    await bar.getByLabel("State").selectOption("todo");
    await expect(page).toHaveURL(new RegExp(`state=todo.*label=${label}`));
    await expect(page.getByRole("link", { name: matchTitle })).toBeVisible();
    await expect(page.getByRole("link", { name: otherTitle })).toHaveCount(0);

    // reloading the URL restores the same filtered list and form state
    await page.reload();
    await expect(page.getByRole("link", { name: matchTitle })).toBeVisible();
    await expect(page.getByRole("link", { name: otherTitle })).toHaveCount(0);
    await expect(bar.getByLabel("State")).toHaveValue("todo");
    await expect(bar.getByLabel("Labels")).toHaveValue(label);

    // changing a filter navigates; the back button restores the previous filtered list
    await bar.getByLabel("State").selectOption("backlog");
    await expect(page).toHaveURL(/state=backlog/);
    await expect(page.getByRole("link", { name: otherTitle })).toBeVisible();
    await expect(page.getByRole("link", { name: matchTitle })).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/state=todo/);
    await expect(page.getByRole("link", { name: matchTitle })).toBeVisible();
  });

  test("text search filters the list and empty results show an empty state", async ({
    signedInPage: page,
  }) => {
    const word = `zebra${salt}`;
    const title = `Search target ${word}`;
    await post(page, "/apps/E2E/issues", { title, state: "todo" });

    const bar = page.getByTestId("filter-bar");
    await bar.getByLabel("Search").fill(word);
    await bar.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(new RegExp(`q=${word}`));
    await expect(page.getByRole("link", { name: title })).toBeVisible();

    // a query with no matches shows a clear empty state
    await bar.getByLabel("Search").fill(`${word}nomatch`);
    await bar.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(new RegExp(`q=${word}nomatch`));
    await expect(page.getByRole("link", { name: title })).toHaveCount(0);
    await expect(page.getByTestId("issues-empty").first()).toContainText("No issues match");

    // clearing filters restores the unfiltered view
    await page.getByRole("link", { name: "Clear" }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test("the app page has the same URL-driven filters", async ({ signedInPage: page }) => {
    const label = `app${salt}`;
    const matchTitle = `App filter match ${salt}`;
    const otherTitle = `App filter other ${salt}`;
    await post(page, "/apps/E2E/issues", { title: matchTitle, state: "todo", labels: [label] });
    await post(page, "/apps/E2E/issues", { title: otherTitle, state: "backlog", labels: [label] });

    await page.goto(`/apps/E2E?state=todo&label=${label}`);
    await expect(page.getByRole("link", { name: matchTitle })).toBeVisible();
    await expect(page.getByRole("link", { name: otherTitle })).toHaveCount(0);

    await page.getByTestId("filter-bar").getByLabel("State").selectOption("backlog");
    await expect(page).toHaveURL(/\/apps\/E2E\?.*state=backlog/);
    await expect(page.getByRole("link", { name: otherTitle })).toBeVisible();
    await expect(page.getByRole("link", { name: matchTitle })).toHaveCount(0);
  });
});
