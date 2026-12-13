/**
 * CRITICAL PATH SUITE — protected.
 * Agents must not weaken or delete these tests without human approval (see AGENTS.md).
 * Runs in CI against a local production build, and can run against a deployment via BASE_URL.
 */
import { expect, test } from "@playwright/test";

test.describe("api", () => {
  test("health endpoint is up", async ({ request }) => {
    const res = await request.get("/api/v1/health");
    expect(res.status()).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  test("protected endpoints reject anonymous requests", async ({ request }) => {
    const res = await request.get("/api/v1/apps");
    expect(res.status()).toBe(401);
    expect((await res.json()).error.code).toBe("unauthorized");
  });

  test("protected endpoints reject invalid tokens", async ({ request }) => {
    const res = await request.get("/api/v1/apps", { headers: { authorization: "Bearer pm_invalid" } });
    // 401 whenever a DB is reachable (deployments, CI); 500 only tolerated for DB-less local runs.
    if (process.env.BASE_URL || process.env.DATABASE_URL) expect(res.status()).toBe(401);
    else expect([401, 500]).toContain(res.status());
  });

  test("MCP endpoint requires authentication", async ({ request }) => {
    const res = await request.post("/api/v1/mcp", {
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(res.status()).toBe(401);
  });

  test("unknown routes return JSON 404", async ({ request }) => {
    const res = await request.get("/api/v1/does-not-exist");
    expect([401, 404]).toContain(res.status());
  });
});

test.describe("web", () => {
  test("anonymous visitors are redirected to sign-in", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/signin/);
    await expect(page.getByRole("button", { name: /sign in with github/i })).toBeVisible();
  });
});
