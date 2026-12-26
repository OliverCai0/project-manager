/**
 * CRITICAL PATH SUITE — protected. The owner creates (plaintext shown once) and revokes an API
 * token from the UI, and a revoked token stops working immediately (PM-7).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("API tokens", () => {
  test("create shows the token once; revoke makes it 401", async ({
    signedInPage: page,
    playwright,
    baseURL,
  }) => {
    const name = unique("e2e-token");
    await page.goto("/settings/tokens");
    await page.getByLabel("Name").fill(name);
    await page.getByLabel("Principal").fill("agent:e2e");
    await page.getByRole("button", { name: "Create token" }).click();

    const created = page.getByTestId("token-created");
    await expect(created).toBeVisible();
    const plaintext = await page.getByLabel("New token").inputValue();
    expect(plaintext).toMatch(/^pm_/);
    await expect(page.getByTestId(`token-${name}`)).toContainText("agent:e2e");
    await expect(page.getByTestId(`token-${name}`)).not.toContainText(plaintext);

    const api = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { authorization: `Bearer ${plaintext}` },
    });
    expect((await api.get("/api/v1/apps")).status()).toBe(200);

    await page.getByRole("button", { name: `Revoke ${name}` }).click();
    await expect(page.getByTestId(`token-${name}`)).toContainText("revoked");
    expect((await api.get("/api/v1/apps")).status()).toBe(401);
    await api.dispose();

    // Reloading never shows the plaintext again.
    await page.reload();
    await expect(page.getByTestId("token-created")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(plaintext);
  });
});
