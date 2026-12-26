/**
 * CRITICAL PATH SUITE — protected. The owner can drain and resume a runner from the web (PM-57),
 * without needing inbound access to the Mac: commands are delivered via the heartbeat response
 * and acknowledged by the runner on its next heartbeat. There's no real runner daemon in this
 * suite, so the runner's side of the heartbeat is simulated via the same API a real runner calls.
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("runner remote control", () => {
  test("owner drains and resumes a runner", async ({ signedInPage: page }) => {
    const name = unique("e2e-runner");
    expect((await page.request.post("/api/v1/runners/heartbeat", { data: { name } })).status()).toBe(200);

    await page.goto("/runners");
    const card = page.getByTestId(`runner-${name}`);
    await expect(card).toBeVisible();
    await expect(card.getByTestId("runner-draining")).toHaveCount(0);

    // Owner drains it: the command is queued, not yet applied.
    await card.getByRole("button", { name: "Drain" }).click();
    await expect(page.getByTestId(`runner-${name}`).getByTestId("runner-pending-command")).toContainText(
      "drain requested",
    );

    // The runner's next heartbeat acknowledges it.
    const acked = await page.request.post("/api/v1/runners/heartbeat", { data: { name, ack: "drain" } });
    expect(acked.status()).toBe(200);
    expect(await acked.json()).toMatchObject({ draining: true, command: null });

    await page.goto("/runners");
    const drained = page.getByTestId(`runner-${name}`);
    await expect(drained.getByTestId("runner-draining")).toBeVisible();
    await expect(drained.getByTestId("runner-last-command")).toContainText("drain done");

    // Owner resumes it.
    await drained.getByRole("button", { name: "Resume" }).click();
    await expect(page.getByTestId(`runner-${name}`).getByTestId("runner-pending-command")).toContainText(
      "resume requested",
    );
    await page.request.post("/api/v1/runners/heartbeat", { data: { name, ack: "resume" } });

    await page.goto("/runners");
    const resumed = page.getByTestId(`runner-${name}`);
    await expect(resumed.getByTestId("runner-draining")).toHaveCount(0);
    await expect(resumed.getByTestId("runner-last-command")).toContainText("resume done");
  });
});
