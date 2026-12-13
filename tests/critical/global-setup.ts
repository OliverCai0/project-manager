/**
 * Prepares the database for signed-in E2E tests: applies migrations and seeds an "E2E" app.
 * Requires DATABASE_URL pointing at a disposable Postgres (CI service container / local Docker).
 */
import { execSync } from "node:child_process";
import pg from "pg";

export default async function globalSetup() {
  if (process.env.BASE_URL) return; // running against a deployment; nothing to seed
  const url = process.env.DATABASE_URL;
  if (!url) {
    if (process.env.CI) throw new Error("CI must provide DATABASE_URL so signed-in critical tests run");
    console.warn("[e2e] DATABASE_URL not set — signed-in tests will be skipped");
    return;
  }
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "postgres"].includes(host)) {
    throw new Error(`[e2e] refusing to seed a non-local database (${host})`);
  }
  execSync("pnpm --filter @pm/db migrate", { stdio: "inherit", env: { ...process.env, DATABASE_URL: url } });
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      "insert into apps (key, name, description) values ('E2E', 'E2E App', 'Seeded by Playwright') on conflict (key) do nothing",
    );
  } finally {
    await client.end();
  }
}
