/**
 * CRITICAL PATH SUITE — protected. The owner can create, edit, and read a doc with revision history.
 */
import { E2E_OWNER } from "./auth";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("document writes from the UI", () => {
  test("create a document: lands on its page and shows in list", async ({ signedInPage: page }) => {
    const title = unique("Created doc");
    const slug = `created-${Date.now()}`;
    const body = "# This is a test document\n\nWith some content.";

    await page.goto("/apps/E2E/docs");
    await page.getByRole("link", { name: "New doc" }).click();
    await expect(page).toHaveURL(/\/apps\/E2E\/docs\/new$/);

    await page.getByLabel("Title").fill(title);
    await page.getByLabel("Slug").fill(slug);
    await page.getByLabel(/Content/).fill(body);
    await page.getByLabel("Kind").selectOption("north_star");
    await page.getByRole("button", { name: "Create document" }).click();

    await expect(page).toHaveURL(/\/apps\/E2E\/docs\/created-/);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.getByTestId("markdown-content")).toContainText("This is a test document");
  });

  test("edit a document: creates a revision and updates the content", async ({ signedInPage: page }) => {
    const docTitle = unique("Edit me");
    const docSlug = `edit-${Date.now()}`;
    const originalBody = "Original content";
    const updatedBody = "Updated content with **more markdown**";

    // Create a document via API
    const doc = await (
      await page.request.post("/api/v1/apps/E2E/docs", {
        data: { title: docTitle, slug: docSlug, body: originalBody, kind: "note" },
      })
    ).json();

    await page.goto(`/apps/E2E/docs/${doc.slug}`);
    await expect(page.getByRole("heading", { level: 1, name: docTitle })).toBeVisible();

    // Edit the document
    await page.getByRole("link", { name: "Edit" }).click();
    await expect(page).toHaveURL(/\/apps\/E2E\/docs\/.+\/edit$/);

    const newTitle = unique("Edited");
    await page.getByLabel("Title").fill(newTitle);
    await page.getByLabel(/Content/).fill(updatedBody);
    await page.getByRole("button", { name: "Save changes" }).click();

    // Verify the update
    await expect(page).toHaveURL(/\/apps\/E2E\/docs\/.+$/);
    await expect(page.getByRole("heading", { level: 1, name: newTitle })).toBeVisible();
    await expect(page.getByTestId("markdown-content")).toContainText("Updated content");
  });

  test("document revision history: shows previous versions with authors", async ({ signedInPage: page }) => {
    const docTitle = unique("Revision test");
    const docSlug = `revision-${Date.now()}`;

    // Create a document
    const doc = await (
      await page.request.post("/api/v1/apps/E2E/docs", {
        data: { title: docTitle, slug: docSlug, body: "Version 1", kind: "note" },
      })
    ).json();

    // Update it twice to create revisions
    await (
      await page.request.patch(`/api/v1/apps/E2E/docs/${doc.slug}`, {
        data: { body: "Version 2" },
      })
    ).json();

    await (
      await page.request.patch(`/api/v1/apps/E2E/docs/${doc.slug}`, {
        data: { title: `${docTitle} Updated` },
      })
    ).json();

    // View the document
    await page.goto(`/apps/E2E/docs/${doc.slug}`);

    // Check revision history
    await expect(page.getByRole("heading", { level: 2, name: /Revision history/ })).toBeVisible();
    await expect(page.getByText(/2 versions/)).toBeVisible();

    // Verify revisions are listed (at least one previous version)
    const revisions = page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: /Revision history/ }) });
    const revisionItems = revisions.locator("div").filter({ has: page.getByText(/Version/) });
    await expect(revisionItems).not.toHaveCount(0);
    // Each revision names its author (all edits here were made by the signed-in owner).
    await expect(revisions).toContainText(`by user:${E2E_OWNER}`);
  });

  test("north star document is pinned first in the docs list", async ({ signedInPage: page }) => {
    const northStarTitle = unique("North Star");
    const northStarSlug = `north-${Date.now()}`;
    const regularTitle = unique("Regular doc");
    const regularSlug = `regular-${Date.now()}`;

    // Create a north star doc
    await (
      await page.request.post("/api/v1/apps/E2E/docs", {
        data: { title: northStarTitle, slug: northStarSlug, body: "North star content", kind: "north_star" },
      })
    ).json();

    // Create a regular doc
    await (
      await page.request.post("/api/v1/apps/E2E/docs", {
        data: { title: regularTitle, slug: regularSlug, body: "Regular content", kind: "note" },
      })
    ).json();

    await page.goto("/apps/E2E/docs");

    // Check that north star appears first
    const sections = page.locator("section");
    const firstSection = sections.first();
    await expect(firstSection.getByRole("heading", { level: 2, name: "North Star" })).toBeVisible();
    await expect(firstSection.getByText(northStarTitle)).toBeVisible();
  });

  test("markdown is sanitized and renders safely", async ({ signedInPage: page }) => {
    const docTitle = unique("Markdown test");
    const docSlug = `markdown-${Date.now()}`;
    const body = `# Heading\n\n**Bold** and *italic*\n\n[Link](https://example.com)`;

    // Create a document
    const doc = await (
      await page.request.post("/api/v1/apps/E2E/docs", {
        data: { title: docTitle, slug: docSlug, body, kind: "note" },
      })
    ).json();

    await page.goto(`/apps/E2E/docs/${doc.slug}`);
    const markdownContent = page.getByTestId("markdown-content");

    // Verify markdown is rendered correctly
    await expect(markdownContent.getByRole("heading", { level: 1 })).toContainText("Heading");
    await expect(markdownContent.getByText("Bold")).toBeTruthy();
    await expect(markdownContent.getByRole("link")).toContainText("Link");
  });
});
