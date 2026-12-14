/**
 * PM-24: global pause switch + runner visibility on /runners.
 * Runs via playwright.e2e.config.ts (pnpm test:e2e); reuses the critical suite's auth fixtures.
 */
import pg from "pg";
import { expect, hasE2EDatabase, test } from "../critical/fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

// The pause switch is global state shared by every test against this server: run serially.
test.describe.configure({ mode: "serial" });

let issueRef = "";

async function withDb<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

test.beforeAll(async () => {
  if (!hasE2EDatabase) return;
  await withDb(async (c) => {
    // Deterministic starting state: not paused, no leftover active runs from earlier e2e runs.
    await c.query("delete from settings where key = 'runners.paused'");
    await c.query(
      `update runs set status = 'cancelled', finished_at = now()
       where agent = 'agent:e2e' and status in ('claimed', 'running')`,
    );
    await c.query(
      `insert into runners (name, principal, hostname, last_heartbeat_at) values
         ('e2e-online', 'runner:e2e', 'e2e-host', now()),
         ('e2e-stale', 'runner:e2e', 'stale-host', now() - interval '30 minutes')
       on conflict (name) do update
         set hostname = excluded.hostname, last_heartbeat_at = excluded.last_heartbeat_at`,
    );
    // An in-progress issue with a running run on the online runner ("current run" column).
    const res = await c.query(
      `with app as (
         update apps set issue_counter = issue_counter + 1 where key = 'E2E' returning id, issue_counter
       ), i as (
         insert into issues (app_id, number, title, state, assignee, created_by)
         select id, issue_counter, 'Pause spec current run', 'in_progress', 'agent:e2e', 'user:e2e-owner'
         from app returning id, app_id, number
       ), r as (
         insert into runs (issue_id, app_id, runner_id, agent, status, lease_expires_at)
         select i.id, i.app_id, runners.id, 'agent:e2e', 'running', now() + interval '15 minutes'
         from i, runners where runners.name = 'e2e-online'
         returning id
       )
       select number from i`,
    );
    issueRef = `E2E-${res.rows[0].number}`;
  });
});

test.afterAll(async () => {
  if (!hasE2EDatabase) return;
  // Never leave the shared test database paused or with a dangling active run.
  await withDb(async (c) => {
    await c.query("delete from settings where key = 'runners.paused'");
    await c.query(
      `update runs set status = 'cancelled', finished_at = now()
       where agent = 'agent:e2e' and status in ('claimed', 'running')`,
    );
  });
});

test("runner list shows host, status, last heartbeat and current run", async ({ signedInPage: page }) => {
  await page.goto("/runners");

  const online = page.getByTestId("runner-e2e-online");
  await expect(online).toContainText("e2e-host");
  await expect(online.getByText("online", { exact: true })).toBeVisible();
  await expect(online).toContainText("UTC"); // last-heartbeat timestamp is rendered
  await expect(online.getByRole("link", { name: new RegExp(issueRef) })).toBeVisible();

  const stale = page.getByTestId("runner-e2e-stale");
  await expect(stale).toContainText("stale-host");
  await expect(stale.getByText("offline", { exact: true })).toBeVisible();
});

test("toggling pause updates the UI state", async ({ signedInPage: page }) => {
  await page.goto("/runners");
  await expect(page.getByTestId("pause-status")).toHaveText("Active");

  await page.getByPlaceholder("Reason (optional)").fill("e2e maintenance");
  await page.getByRole("button", { name: "Pause claims" }).click();
  await expect(page.getByTestId("pause-status")).toHaveText("Paused");
  await expect(page.getByText("Reason: e2e maintenance")).toBeVisible();

  // The API agrees, so claims will return nothing (claim behavior itself is covered by the API test).
  const paused = await (await page.request.get("/api/v1/settings/pause")).json();
  expect(paused).toMatchObject({ paused: true, reason: "e2e maintenance", by: "user:e2e-owner" });

  await page.getByRole("button", { name: "Resume claims" }).click();
  await expect(page.getByTestId("pause-status")).toHaveText("Active");
  expect(await (await page.request.get("/api/v1/settings/pause")).json()).toMatchObject({ paused: false });
});
