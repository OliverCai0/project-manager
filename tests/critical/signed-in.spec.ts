/**
 * CRITICAL PATH SUITE — protected. Signed-in owner behavior and session security.
 */
import { E2E_OWNER, mintSessionCookie } from "./auth";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

test.describe("signed-in owner", () => {
  test("sees the app list", async ({ signedInPage: page }) => {
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Project Manager" })).toBeVisible();
    await expect(page.getByText(E2E_OWNER)).toBeVisible();
    await expect(page.getByRole("heading", { name: "E2E App" })).toBeVisible();
  });

  test("can call the API with the browser session", async ({ signedInPage: page }) => {
    const res = await page.request.get("/api/v1/me");
    expect(res.status()).toBe(200);
    expect(await res.json()).toMatchObject({ id: `user:${E2E_OWNER}`, kind: "user" });
  });

  test("is sent home from /signin", async ({ signedInPage: page }) => {
    await page.goto("/signin");
    await expect(page).toHaveURL(/\/$/);
  });
});

test.describe("session security", () => {
  test("a session forged with the wrong secret is rejected", async ({ page, context, baseURL }) => {
    await context.addCookies([
      await mintSessionCookie(baseURL as string, { login: E2E_OWNER, secret: "attacker-guess" }),
    ]);
    await page.goto("/");
    await expect(page).toHaveURL(/\/signin/);
    expect((await page.request.get("/api/v1/me")).status()).toBe(401);
  });

  test("a valid session for a login not on the allowlist is rejected", async ({ page, context, baseURL }) => {
    await context.addCookies([await mintSessionCookie(baseURL as string, { login: "intruder" })]);
    await page.goto("/");
    await expect(page).toHaveURL(/\/signin/);
    expect((await page.request.get("/api/v1/me")).status()).toBe(401);
  });
});
