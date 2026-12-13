import { test as base, type Page } from "@playwright/test";
import { E2E_OWNER, mintSessionCookie } from "./auth";

/** True when the suite has a seeded database and a server running with the E2E secret. */
export const hasE2EDatabase = !!process.env.DATABASE_URL && !process.env.BASE_URL;

export const test = base.extend<{ signedInPage: Page }>({
  /** A page signed in as the E2E owner, already loaded at `/`. */
  signedInPage: async ({ page, context, baseURL }, use) => {
    if (!baseURL) throw new Error("baseURL is required");
    await context.addCookies([await mintSessionCookie(baseURL, { login: E2E_OWNER })]);
    await page.goto("/");
    await use(page);
  },
});

export { expect } from "@playwright/test";
