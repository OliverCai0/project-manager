/**
 * CRITICAL PATH SUITE — protected. The owner can give a blocked issue fresh runner attempts.
 */
import { E2E_OWNER } from "./auth";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("reset runner attempts", () => {
  test("owner resets attempts and unblocks a blocked issue", async ({ signedInPage: page }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Stuck issue"), state: "todo" },
      })
    ).json();
    // Simulate an issue the runner gave up on (owner session has admin scope for attemptCount).
    const patched = await page.request.patch(`/api/v1/issues/${issue.ref}`, {
      data: { state: "blocked", attemptCount: 3, assignee: "agent:worker" },
    });
    expect(patched.status()).toBe(200);

    await page.goto(`/issues/${issue.ref}`);
    await expect(page.getByTestId("issue-attempts")).toHaveText("3");
    await page.getByRole("button", { name: "Reset attempts & unblock" }).click();

    await expect(page.getByTestId("issue-attempts")).toHaveText("0");
    await expect(page.getByTestId("issue-state")).toHaveText("todo");
    await expect(page.getByTestId("issue-meta")).toContainText("Unassigned");
    await expect(page.getByRole("button", { name: /Reset attempts/ })).toHaveCount(0);
    await expect(page.getByTestId("comment").last()).toContainText("Owner reset runner attempts (3 → 0)");

    const activity = (await (await page.request.get(`/api/v1/issues/${issue.ref}/activity`)).json()).activity;
    expect(activity.at(-2)).toMatchObject({ actor: `user:${E2E_OWNER}` });
  });

  test("no reset button when an issue has no used attempts", async ({ signedInPage: page }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", { data: { title: unique("Fresh issue") } })
    ).json();
    await page.goto(`/issues/${issue.ref}`);
    await expect(page.getByTestId("issue-attempts")).toHaveText("0");
    await expect(page.getByRole("button", { name: /Reset attempts/ })).toHaveCount(0);
  });
});
