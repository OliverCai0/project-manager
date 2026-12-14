/**
 * CRITICAL PATH SUITE — protected. The owner can create, edit, move and comment on issues in the UI.
 */
import { E2E_OWNER } from "./auth";
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

const unique = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test.describe("issue writes from the UI", () => {
  test("create an issue: gets the next ref and lands on its page", async ({ signedInPage: page }) => {
    const before = await (await page.request.get("/api/v1/apps/E2E")).json();
    const title = unique("Created in UI");

    await page.goto("/");
    await page.getByRole("link", { name: "New issue" }).first().click();
    await expect(page).toHaveURL(/\/apps\/E2E\/issues\/new$/);
    await page.getByLabel("Title").fill(title);
    await page.getByLabel(/Acceptance criteria/).fill("- it exists");
    await page.getByLabel("Priority").selectOption({ label: "High" });
    await page.getByLabel(/Labels/).fill("ui, e2e");
    await page.getByRole("button", { name: "Create issue" }).click();

    // Tests run in parallel, so other issues may be created concurrently: assert a fresh, higher number.
    await expect(page).toHaveURL(/\/issues\/E2E-\d+$/);
    const number = Number(page.url().split("-").pop());
    expect(number).toBeGreaterThan(before.issueCounter);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    const meta = page.getByTestId("issue-meta");
    await expect(meta).toContainText("High");
    await expect(meta).toContainText("e2e");
    await expect(page.getByTestId("activity")).toContainText(`${E2E_OWNER} created the issue`);
  });

  test("validation errors are shown inline and input is kept", async ({ signedInPage: page }) => {
    await page.goto("/apps/E2E/issues/new");
    await page.getByLabel(/Description/).fill("keep me");
    await page.getByRole("button", { name: "Create issue" }).click();
    await expect(page.getByTestId("error-title")).toBeVisible();
    await expect(page).toHaveURL(/\/apps\/E2E\/issues\/new$/);
    await expect(page.getByLabel(/Description/)).toHaveValue("keep me");

    await page.getByLabel("Title").fill(unique("Bad parent"));
    await page.getByLabel(/Parent/).fill("E2E-999999");
    await page.getByRole("button", { name: "Create issue" }).click();
    await expect(page.getByTestId("error-parentRef")).toBeVisible();
  });

  test("changing state on the detail page records state_changed by the owner", async ({
    signedInPage: page,
  }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Move me"), state: "todo" },
      })
    ).json();
    await page.goto(`/issues/${issue.ref}`);
    await page.getByLabel("Change state").selectOption("in_review");

    await expect(page.getByTestId("issue-state")).toHaveText("in review");
    await expect(page.getByTestId("activity")).toContainText("moved todo → in review");

    const activity = (await (await page.request.get(`/api/v1/issues/${issue.ref}/activity`)).json()).activity;
    const change = activity.find((a: { type: string }) => a.type === "issue.state_changed");
    expect(change).toMatchObject({ actor: `user:${E2E_OWNER}` });
  });

  test("edit page updates fields and clears optional ones", async ({ signedInPage: page }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", {
        data: { title: unique("Edit me"), description: "old description", assignee: "agent:someone" },
      })
    ).json();
    const newTitle = unique("Edited");
    await page.goto(`/issues/${issue.ref}`);
    await page.getByRole("link", { name: "Edit" }).click();
    await page.getByLabel("Title").fill(newTitle);
    await page.getByLabel(/Description/).fill("");
    await page.getByLabel(/Assignee/).fill("");
    await page.getByLabel("Risk").selectOption("high");
    await page.getByRole("button", { name: "Save changes" }).click();

    await expect(page).toHaveURL(new RegExp(`/issues/${issue.ref}$`));
    await expect(page.getByRole("heading", { name: newTitle })).toBeVisible();
    await expect(page.getByText("No description.")).toBeVisible();
    await expect(page.getByTestId("issue-meta")).toContainText("Unassigned");
    await expect(page.getByTestId("issue-meta")).toContainText("high");
  });

  test("comment from the UI is attributed to the owner; empty comments are rejected", async ({
    signedInPage: page,
  }) => {
    const issue = await (
      await page.request.post("/api/v1/apps/E2E/issues", { data: { title: unique("Discuss me") } })
    ).json();
    await page.goto(`/issues/${issue.ref}`);

    await page.getByRole("button", { name: "Comment" }).click();
    await expect(page.getByTestId("error-body")).toBeVisible();

    await page.getByLabel("New comment").fill("Owner says **ship it**");
    await page.getByRole("button", { name: "Comment" }).click();
    await expect(page.getByTestId("comment")).toHaveCount(1);
    await expect(page.getByTestId("comment")).toContainText("ship it");
    await expect(page.getByTestId("comment")).toContainText(E2E_OWNER);
    await expect(page.getByLabel("New comment")).toHaveValue("");

    const comments = (await (await page.request.get(`/api/v1/issues/${issue.ref}/comments`)).json()).comments;
    expect(comments[0]).toMatchObject({ author: `user:${E2E_OWNER}` });
  });

  test("server actions reject anonymous callers", async ({ page }) => {
    await page.goto("/apps/E2E/issues/new");
    await expect(page).toHaveURL(/\/signin/);
  });
});
