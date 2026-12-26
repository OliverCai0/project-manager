/**
 * CRITICAL PATH SUITE — protected. The owner sees what needs their attention on /alerts (PM-55).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("owner alerts", () => {
  test("a blocked issue shows up on /alerts after a check, and clears when unblocked", async ({
    signedInPage: page,
  }) => {
    const title = unique("Blocked for alerts");
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", { data: { title, state: "blocked" } })
    ).json();

    await page.goto("/alerts");
    await expect(page.getByRole("heading", { name: "Alerts" })).toBeVisible();
    await page.getByRole("button", { name: "Run check now" }).click();

    const firing = page.getByTestId("alerts-firing");
    await expect(firing.getByText(`${issue.ref} is blocked`)).toBeVisible();
    await expect(firing.getByText(title)).toBeVisible();

    expect(
      (await page.request.patch(`/api/v1/issues/${issue.ref}`, { data: { state: "todo" } })).status(),
    ).toBe(200);
    await page.getByRole("button", { name: "Run check now" }).click();
    await expect(firing.getByText(`${issue.ref} is blocked`)).toHaveCount(0);
    await expect(
      page.getByTestId("alerts-resolved").getByText(`${issue.ref} is blocked`).first(),
    ).toBeVisible();
  });

  test("the scheduled check endpoint refuses anonymous callers", async ({ playwright, baseURL }) => {
    const anon = await playwright.request.newContext({ baseURL });
    expect((await anon.post("/api/v1/alerts/check")).status()).toBe(401);
    await anon.dispose();
  });
});
