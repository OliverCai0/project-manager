/**
 * CRITICAL PATH SUITE — protected. ⌘K jumps to an issue by ref/title and creates an issue (PM-8).
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("command palette", () => {
  test("Ctrl+K → type a title → Enter opens the issue", async ({ signedInPage: page }) => {
    const title = unique("Palette target");
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", { data: { title, state: "todo" } })
    ).json();

    await page.keyboard.press("Control+k");
    const input = page.getByLabel("Search issues and commands");
    await expect(input).toBeFocused();
    await input.fill(title);
    await expect(page.getByTestId(`palette-issue:${issue.ref}`)).toBeVisible();
    await input.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/issues/${issue.ref}$`));
  });

  test("typing a ref jumps straight to it", async ({ signedInPage: page }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Palette ref"), state: "todo" },
      })
    ).json();
    await page.getByRole("button", { name: /^Search/ }).click();
    await page.getByLabel("Search issues and commands").fill(issue.ref.toLowerCase());
    await page.getByTestId(`palette-issue:${issue.ref}`).click();
    await expect(page).toHaveURL(new RegExp(`/issues/${issue.ref}$`));
  });

  test("create issue from the palette prefills the title", async ({ signedInPage: page }) => {
    const title = unique("Palette created");
    await page.keyboard.press("Control+k");
    await page.getByLabel("Search issues and commands").fill(title);
    await page.getByTestId("palette-create:E2E").click();
    await expect(page).toHaveURL(/\/apps\/E2E\/issues\/new\?title=/);
    await expect(page.getByLabel("Title")).toHaveValue(title);
  });

  test("Escape closes it", async ({ signedInPage: page }) => {
    await page.keyboard.press("Control+k");
    const input = page.getByLabel("Search issues and commands");
    await expect(input).toBeVisible();
    await input.press("Escape");
    await expect(input).toHaveCount(0);
  });
});
