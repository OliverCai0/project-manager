/**
 * CRITICAL PATH SUITE — protected. The metrics page renders for the owner (PM-37).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

test.describe("metrics", () => {
  test("renders the summary, charts and range switcher", async ({ signedInPage: page }) => {
    await page.goto("/metrics");
    await expect(page.getByRole("heading", { name: "Metrics" })).toBeVisible();
    await expect(page.getByTestId("metrics-summary")).toContainText("Success rate");
    await expect(page.getByRole("img", { name: "Runs per day" })).toBeVisible();
    await expect(page.getByTestId("metrics-models")).toBeVisible();
    await expect(page.getByTestId("metrics-runners")).toBeVisible();

    await page.getByRole("link", { name: "30d" }).click();
    await expect(page).toHaveURL(/\/metrics\?days=30$/);
    await expect(page.getByRole("link", { name: "30d" })).toHaveAttribute("aria-current", "page");
  });

  test("the metrics API answers with read scope", async ({ signedInPage: page }) => {
    const r = await page.request.get("/api/v1/metrics?days=3");
    expect(r.status()).toBe(200);
    expect((await r.json()).perDay).toHaveLength(3);
  });

  test("is owner-only", async ({ page }) => {
    await page.goto("/metrics");
    await expect(page).toHaveURL(/\/signin/);
  });
});
