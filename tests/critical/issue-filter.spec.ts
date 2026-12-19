/**
 * CRITICAL PATH SUITE — issue filtering (PM-9).
 * Filters live in the URL: shareable, reload- and back-button safe. Tests seed their own
 * uniquely-tagged issues so they are deterministic and idempotent under parallel runs.
 */
import type { Page } from "@playwright/test";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

/** Unique alphanumeric token (full-text-search friendly: no dashes, one lexeme). */
const uniqueWord = () => `zq${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

async function createIssue(page: Page, data: Record<string, unknown>) {
  const res = await page.request.post("/api/v1/apps/E2E/issues", { data });
  expect(res.ok()).toBe(true);
  return res.json();
}

test.describe("issue filtering in the UI", () => {
  test("filter bar updates the URL; reloading restores the filtered list and form state", async ({
    signedInPage: page,
  }) => {
    const label = uniqueWord();
    await createIssue(page, { title: `Alpha ${label}`, state: "todo", priority: 2, labels: [label] });
    await createIssue(page, { title: `Beta ${label}`, state: "in_review", priority: 4, labels: [label] });

    // scope to this run's issues via the unique label; other tests create issues concurrently
    await page.goto(`/apps/E2E?label=${label}`);
    await expect(page.getByTestId("issue-row")).toHaveCount(2);

    await page.getByLabel("Filter state").selectOption("todo");
    await expect(page).toHaveURL(new RegExp(`\\?state=todo&label=${label}$`));
    await expect(page.getByTestId("issue-row")).toHaveCount(1);
    await expect(page.getByTestId("issue-row")).toContainText(`Alpha ${label}`);

    // reloading the same URL restores the same filtered list and form state
    await page.reload();
    await expect(page.getByTestId("issue-row")).toHaveCount(1);
    await expect(page.getByTestId("issue-row")).toContainText(`Alpha ${label}`);
    await expect(page.getByLabel("Filter state")).toHaveValue("todo");
    await expect(page.getByLabel("Filter labels")).toHaveValue(label);

    // back button returns to the previous filter set
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`\\?label=${label}$`));
    await expect(page.getByTestId("issue-row")).toHaveCount(2);
  });

  test("text search ranks title matches first", async ({ signedInPage: page }) => {
    const label = uniqueWord();
    const word = uniqueWord();
    // Create the title match FIRST: the default order (newest first) would rank the
    // description-only match on top, so a passing assertion proves q reorders by title match.
    await createIssue(page, { title: `${word} in the title`, labels: [label] });
    await createIssue(page, {
      title: `Mentions nothing special ${label}`,
      description: `${word} appears only in the description: ${word}, ${word}.`,
      labels: [label],
    });

    await page.goto(`/apps/E2E?label=${label}`);
    await page.getByLabel("Search issues").fill(word);
    await page.getByRole("button", { name: "Filter" }).click();

    await expect(page).toHaveURL(new RegExp(`label=${label}&q=${word}$`));
    const rows = page.getByTestId("issue-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(`${word} in the title`);
  });

  test("empty result shows a clear empty state", async ({ signedInPage: page }) => {
    const missing = uniqueWord();
    await page.goto(`/apps/E2E?q=${missing}`);
    await expect(page.getByTestId("issue-row")).toHaveCount(0);
    await expect(page.getByTestId("empty-issues")).toHaveText("No issues match the current filters.");
  });

  test("home page has the same URL-driven filter bar", async ({ signedInPage: page }) => {
    const label = uniqueWord();
    const issue = await createIssue(page, { title: `Home filter ${label}`, labels: [label] });

    await page.goto("/");
    await page.getByLabel("Filter labels").fill(label);
    await page.getByRole("button", { name: "Filter" }).click();

    await expect(page).toHaveURL(new RegExp(`/\\?label=${label}$`));
    await expect(page.getByTestId("issue-row")).toHaveCount(1);
    await expect(page.getByTestId("issue-row")).toContainText(issue.title);

    await page.reload();
    await expect(page.getByTestId("issue-row")).toHaveCount(1);
    await expect(page.getByLabel("Filter labels")).toHaveValue(label);
  });
});
