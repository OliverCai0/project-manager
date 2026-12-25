/**
 * CRITICAL PATH SUITE — protected. The owner can create and edit agent profiles and routing
 * rules, and see which profile an issue is routed to (PM-39).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("profile & routing-rule settings", () => {
  test("owner creates and edits a profile", async ({ signedInPage: page }) => {
    const name = unique("e2e-profile");

    await page.goto("/settings");
    await page.getByRole("link", { name: "New profile" }).click();
    await expect(page).toHaveURL(/\/settings\/profiles\/new$/);

    await page.getByLabel("Name").fill(name);
    await page.getByLabel("Model", { exact: true }).fill("haiku");
    await page.getByLabel("Max agent minutes").fill("45");
    await page.getByRole("button", { name: "Create profile" }).click();

    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByTestId(`profile-${name}`)).toContainText("haiku");
    await expect(page.getByTestId(`profile-${name}`)).toContainText("45");

    await page.getByTestId(`profile-${name}`).getByRole("link", { name: "Edit" }).click();
    await expect(page).toHaveURL(new RegExp(`/settings/profiles/${name}/edit$`));
    await page.getByLabel("Model", { exact: true }).fill("opus");
    await page.getByRole("button", { name: "Save changes" }).click();

    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByTestId(`profile-${name}`)).toContainText("opus");
  });

  test("owner creates and edits a routing rule; a matching issue shows where it would route", async ({
    signedInPage: page,
  }) => {
    const profileName = unique("e2e-profile");
    const created = await page.request.post("/api/v1/profiles", {
      data: { name: profileName, model: "opus" },
    });
    expect(created.status()).toBe(201);

    const label = unique("e2e-label");
    await page.goto("/settings/rules/new");
    await page.getByLabel("Profile").selectOption(profileName);
    await page.getByLabel("Label (optional)").fill(label);
    await page.getByRole("button", { name: "Create rule" }).click();

    await expect(page).toHaveURL(/\/settings$/);
    const row = page.locator('[data-testid^="rule-"]').filter({ hasText: label });
    await expect(row).toContainText(profileName);
    const ruleTestId = await row.getAttribute("data-testid");

    await row.getByRole("link", { name: "Edit" }).click();
    await expect(page).toHaveURL(/\/settings\/rules\/.+\/edit$/);
    await page.getByLabel("Risk level (optional)").selectOption("high");
    await page.getByRole("button", { name: "Save changes" }).click();

    await expect(page).toHaveURL(/\/settings$/);
    const editedRow = page.getByTestId(ruleTestId as string);
    await expect(editedRow).toContainText("high");
    await expect(editedRow).toContainText(profileName);

    // An issue carrying the rule's label and risk level routes to its profile.
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Routes via rule"), labels: [label], riskLevel: "high" },
      })
    ).json();
    await page.goto(`/issues/${issue.ref}`);
    await expect(page.getByTestId("issue-routed-profile")).toContainText(profileName);
  });
});
