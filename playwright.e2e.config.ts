import { defineConfig, devices } from "@playwright/test";
import { E2E_AUTH_SECRET, E2E_OWNER } from "./tests/critical/auth";

/**
 * Non-critical E2E suite (tests/e2e). Same setup as the critical suite (playwright.config.ts)
 * but lives outside the protected tests/critical path so agents can extend it.
 * Run with: pnpm test:e2e (requires a prior `pnpm build` and a local DATABASE_URL).
 */
const PORT = Number(process.env.PORT ?? 3101);
/** Set BASE_URL to run against a deployed (e.g. Vercel preview) URL. */
const externalBaseUrl = process.env.BASE_URL;
/** Lets CI reach Vercel previews behind Deployment Protection (header + cookie for browser navigations). */
const bypassSecret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/critical/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: externalBaseUrl ?? `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    extraHTTPHeaders:
      externalBaseUrl && bypassSecret
        ? { "x-vercel-protection-bypass": bypassSecret, "x-vercel-set-bypass-cookie": "true" }
        : undefined,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: externalBaseUrl
    ? undefined
    : {
        // Requires a prior `pnpm build`.
        command: `pnpm --filter @pm/web exec next start -p ${PORT}`,
        url: `http://localhost:${PORT}/api/v1/health`,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
        env: {
          // Public dummy values: the test server must never hold real credentials.
          AUTH_SECRET: E2E_AUTH_SECRET,
          AUTH_TRUST_HOST: "true",
          AUTH_GITHUB_ID: "dummy",
          AUTH_GITHUB_SECRET: "dummy",
          ALLOWED_GITHUB_LOGINS: E2E_OWNER,
          ...(process.env.DATABASE_URL ? { DATABASE_URL: process.env.DATABASE_URL } : {}),
        },
      },
});
