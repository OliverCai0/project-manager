/**
 * CRITICAL PATH SUITE — protected. The owner can inspect an issue in full.
 */
import { expect, hasE2EDatabase, test } from "./fixtures";

test.skip(!hasE2EDatabase, "needs a seeded local/CI database (DATABASE_URL) and the E2E test server");

test.describe("issue detail page", () => {
  test("shows fields, markdown, sub-issues, blockers, comments and activity", async ({
    signedInPage: page,
  }) => {
    const api = page.request;
    const post = async (path: string, data: unknown) => {
      const res = await api.post(`/api/v1${path}`, { data });
      expect(res.status(), `${path}: ${await res.text()}`).toBeLessThan(300);
      return res.json();
    };

    const blocker = await post("/apps/E2E/issues", { title: "Blocker issue", state: "todo" });
    const issue = await post("/apps/E2E/issues", {
      title: "Detail page subject",
      state: "in_progress",
      priority: 1,
      riskLevel: "high",
      labels: ["ui", "e2e"],
      assignee: "agent:tester",
      description: "Some **bold** text <script>window.__pwned = true</script>",
      acceptanceCriteria: "- [ ] first criterion\n- [x] second criterion",
    });
    const child = await post("/apps/E2E/issues", { title: "Child issue", parentRef: issue.ref });
    await post(`/issues/${issue.ref}/dependencies`, { blockedByRef: blocker.ref });
    await post(`/issues/${issue.ref}/comments`, { body: "Looks *good* to me" });

    await page.goto(`/issues/${issue.ref}`);

    await expect(page.getByRole("heading", { name: "Detail page subject" })).toBeVisible();
    await expect(page.getByTestId("issue-ref")).toHaveText(issue.ref);

    const meta = page.getByTestId("issue-meta");
    await expect(meta).toContainText("in progress");
    await expect(meta).toContainText("Urgent");
    await expect(meta).toContainText("high");
    await expect(meta).toContainText("tester");
    await expect(meta).toContainText("ui");

    // Markdown rendered; raw HTML not executed
    await expect(page.locator(".md strong", { hasText: "bold" })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __pwned?: boolean }).__pwned)).toBeUndefined();
    await expect(page.locator(".md script")).toHaveCount(0);
    await expect(page.getByText("second criterion")).toBeVisible();

    await expect(page.getByRole("link", { name: new RegExp(`${child.ref}.*Child issue`) })).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(`${blocker.ref}.*Blocker issue`) })).toBeVisible();

    await expect(page.getByTestId("comment")).toHaveCount(1);
    await expect(page.getByTestId("comment")).toContainText("Looks good to me");

    const activity = page.getByTestId("activity");
    await expect(activity).toContainText("created the issue");
    await expect(activity).toContainText(`added blocker ${blocker.ref}`);
    await expect(activity).toContainText("commented");

    // Navigating to a sub-issue shows its parent breadcrumb
    await page.getByRole("link", { name: new RegExp(`${child.ref}.*Child issue`) }).click();
    await expect(page.getByRole("heading", { name: "Child issue" })).toBeVisible();
    await expect(
      page.getByRole("link", { name: new RegExp(`${issue.ref} Detail page subject`) }),
    ).toBeVisible();
  });

  test("home list links to the issue page", async ({ signedInPage: page }) => {
    // Unique per run: the DB persists across local runs and CI retries.
    const title = `Linked from home ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await page.request.post("/api/v1/apps/E2E/issues", { data: { title } });
    const issue = await res.json();
    await page.goto("/");
    await page.getByRole("link", { name: title }).click();
    await expect(page).toHaveURL(new RegExp(`/issues/${issue.ref}$`));
  });

  test("unknown and malformed refs show the 404 page", async ({ signedInPage: page }) => {
    for (const ref of ["E2E-99999", "not-a-ref"]) {
      const res = await page.goto(`/issues/${ref}`);
      expect(res?.status()).toBe(404);
      await expect(page.getByRole("heading", { name: "Issue not found" })).toBeVisible();
    }
  });

  test("anonymous visitors are sent to sign-in", async ({ page }) => {
    await page.goto("/issues/E2E-1");
    await expect(page).toHaveURL(/\/signin/);
  });
});
