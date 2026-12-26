/**
 * CRITICAL PATH SUITE — protected. AWS cloud runners (PM-61): the owner starts and stops a runner
 * from the Infrastructure page, and every start shows an explicit confirmation with the hourly
 * cost. Runs against the in-memory fake EC2 client — the server is in "sandbox" mode off Vercel
 * (local/CI), so this never touches real AWS or incurs spend.
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("cloud runner infrastructure", () => {
  test("owner starts a runner after confirming the hourly cost, then stops it", async ({
    signedInPage: page,
  }) => {
    const name = unique("e2e-cloud");

    await page.goto("/infra");
    // Sandbox mode: the page is enabled (not the "AWS not set up" state).
    await expect(page.getByTestId("infra-not-configured")).toHaveCount(0);
    await expect(page.getByTestId("infra-sandbox")).toBeVisible();

    // Fill in the start form and move to the confirmation step.
    await page.getByTestId("infra-instance-type").selectOption("t3.small");
    await page.getByTestId("infra-timer-hours").fill("4");
    await page.getByTestId("infra-name").fill(name);
    await page.getByTestId("infra-review-start").click();

    // The confirmation must show the hourly cost before anything is launched.
    const confirm = page.getByTestId("infra-confirm");
    await expect(confirm).toBeVisible();
    await expect(page.getByTestId("infra-confirm-hourly")).toHaveText("$0.0208/hr");

    await page.getByTestId("infra-confirm-start").click();

    // The instance shows up as running, with its type and hourly price.
    const running = page.getByTestId("infra-running");
    await expect(running).toContainText(name);
    await expect(running).toContainText("t3.small");
    await expect(running).toContainText("$0.0208/hr");

    // Stop it; it leaves the running list.
    const card = running.locator('[data-testid^="infra-instance-"]', { hasText: name });
    await card.getByTestId("infra-stop").click();
    await expect(page.getByTestId("infra-running")).not.toContainText(name);
  });
});
