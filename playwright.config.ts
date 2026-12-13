import { defineConfig, devices } from "@playwright/test";
import { E2E_AUTH_SECRET, E2E_OWNER } from "./tests/critical/auth";

const PORT = Number(process.env.PORT ?? 3100);
/** Set BASE_URL to run the critical suite against a deployed (e.g. Vercel preview) URL. */
const externalBaseUrl = process.env.BASE_URL;

export default defineConfig({
  testDir: "./tests/critical",
  globalSetup: "./tests/critical/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: externalBaseUrl ?? `http://localhost:${PORT}`,
    trace: "retain-on-failure",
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
