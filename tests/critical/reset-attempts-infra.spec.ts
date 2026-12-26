/**
 * CRITICAL PATH SUITE — protected. Reset attempts also clears the infra-cancel streak (PM-51),
 * so an issue the infra cap blocked isn't re-blocked by its very next infra cancellation.
 */
import { E2E_OWNER } from "./auth";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("reset runner attempts also clears the infra-cancel streak", () => {
  test("owner reset zeroes attemptCount and infraCancelCount together", async ({ signedInPage: page }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Stuck issue"), state: "todo" },
      })
    ).json();
    const patched = await page.request.patch(`/api/v1/issues/${issue.ref}`, {
      data: { state: "blocked", attemptCount: 3, infraCancelCount: 5, assignee: "agent:worker" },
    });
    expect(patched.status()).toBe(200);

    await page.goto(`/issues/${issue.ref}`);
    await expect(page.getByTestId("issue-attempts")).toHaveText("3");
    await expect(page.getByTestId("issue-infra-cancels")).toHaveText("infra cancels: 5");
    await page.getByRole("button", { name: "Reset attempts & unblock" }).click();

    await expect(page.getByTestId("issue-attempts")).toHaveText("0");
    await expect(page.getByTestId("issue-infra-cancels")).toHaveCount(0);
    await expect(page.getByTestId("issue-state")).toHaveText("todo");
    await expect(page.getByTestId("comment").last()).toContainText("infra cancels (5 → 0)");

    const activity = (await (await page.request.get(`/api/v1/issues/${issue.ref}/activity`)).json()).activity;
    expect(activity.at(-2)).toMatchObject({ actor: `user:${E2E_OWNER}` });

    const refreshed = await (await page.request.get(`/api/v1/issues/${issue.ref}`)).json();
    expect(refreshed).toMatchObject({ attemptCount: 0, infraCancelCount: 0 });
  });

  test("reset also unblocks an issue blocked purely by the infra-cancel streak", async ({
    signedInPage: page,
  }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Infra-blocked issue"), state: "todo" },
      })
    ).json();
    // Infra cancellations never burn an attempt (PM-47), so attemptCount can be 0 while blocked.
    const patched = await page.request.patch(`/api/v1/issues/${issue.ref}`, {
      data: { state: "blocked", attemptCount: 0, infraCancelCount: 5 },
    });
    expect(patched.status()).toBe(200);

    await page.goto(`/issues/${issue.ref}`);
    await expect(page.getByTestId("issue-infra-cancels")).toHaveText("infra cancels: 5");
    await page.getByRole("button", { name: "Reset attempts & unblock" }).click();

    await expect(page.getByTestId("issue-infra-cancels")).toHaveCount(0);
    await expect(page.getByTestId("issue-state")).toHaveText("todo");

    const refreshed = await (await page.request.get(`/api/v1/issues/${issue.ref}`)).json();
    expect(refreshed).toMatchObject({ attemptCount: 0, infraCancelCount: 0 });
  });
});
