/**
 * CRITICAL PATH SUITE — protected. The owner can read the daily digest (PM-63).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("daily digest", () => {
  test("shows shipped and blocked issues from the last 24h", async ({ signedInPage: page }) => {
    const shippedTitle = unique("Digest shipped");
    const shipped = await (
      await page.request.post("/api/v1/apps/E2E/issues", { data: { title: shippedTitle, state: "todo" } })
    ).json();
    expect(
      (await page.request.patch(`/api/v1/issues/${shipped.ref}`, { data: { state: "done" } })).status(),
    ).toBe(200);
    const blockedTitle = unique("Digest blocked");
    await page.request.post("/api/v1/apps/E2E/issues", { data: { title: blockedTitle, state: "blocked" } });

    await page.goto("/digest");
    await expect(page.getByRole("heading", { name: "Daily digest" })).toBeVisible();
    await expect(page.getByTestId("digest-counts")).toBeVisible();
    await expect(page.getByTestId("digest-shipped").getByText(shippedTitle)).toBeVisible();
    await expect(page.getByTestId("digest-blocked").getByText(blockedTitle)).toBeVisible();
  });

  test("is owner-only", async ({ page }) => {
    await page.goto("/digest");
    await expect(page).toHaveURL(/\/signin/);
  });
});
