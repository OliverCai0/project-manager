import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { vercelRestClient } from "./preview-clients";

let server: Server | undefined;
afterEach(() => server?.close());

/** Minimal fake of the Vercel REST API, shaped like real responses (previews have target: null). */
async function fakeVercel(deployments: unknown[]) {
  const seen: string[] = [];
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url?.startsWith("/v6/deployments")) {
      const target = new URL(req.url, "http://x").searchParams.get("target");
      const list = (deployments as { target: string | null }[]).filter((d) =>
        target === "preview" ? d.target !== "production" : true,
      );
      return res.end(JSON.stringify({ deployments: list }));
    }
    if (req.method === "GET" && req.url?.startsWith("/v13/deployments/")) {
      return res.end(JSON.stringify({ errorMessage: "Resource provisioning failed" }));
    }
    if (req.method === "DELETE") return res.end(JSON.stringify({ state: "DELETED" }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, seen };
}

describe("vercelRestClient", () => {
  it("lists previews even though Vercel reports target: null, and never returns production", async () => {
    const { baseUrl, seen } = await fakeVercel([
      {
        uid: "p1",
        url: "a.vercel.app",
        state: "READY",
        target: null,
        createdAt: 1,
        meta: { githubCommitRef: "agent/x" },
      },
      {
        uid: "e1",
        url: "b.vercel.app",
        state: "ERROR",
        target: null,
        createdAt: 2,
        meta: { githubCommitRef: "agent/y" },
      },
      {
        uid: "prod",
        url: "c.vercel.app",
        state: "READY",
        target: "production",
        createdAt: 3,
        meta: { githubCommitRef: "main" },
      },
    ]);
    const client = vercelRestClient({ project: "project-manager", team: "team_x", token: "t", baseUrl });
    const list = await client.listDeployments();
    expect(list.map((d) => [d.id, d.target])).toEqual([
      ["p1", "preview"],
      ["e1", "preview"],
    ]);
    expect(list.find((d) => d.id === "e1")?.errorMessage).toBe("Resource provisioning failed");
    expect(seen[0]).toContain("target=preview");
    await client.deleteDeployment({ id: "p1", url: "a.vercel.app" });
    expect(seen.at(-1)).toBe("DELETE /v13/deployments/p1?teamId=team_x");
  });
});

/** Fake Vercel server that 403s with invalidToken a fixed number of times, then succeeds. */
async function fakeVercelWithExpiringToken(invalidResponses: number) {
  let calls = 0;
  const authHeaders: string[] = [];
  server = createServer((req, res) => {
    calls++;
    authHeaders.push(req.headers.authorization ?? "");
    res.setHeader("content-type", "application/json");
    if (calls <= invalidResponses) {
      res.statusCode = 403;
      return res.end(
        JSON.stringify({ error: { code: "invalidToken", message: "The access token is invalid" } }),
      );
    }
    return res.end(JSON.stringify({ deployments: [] }));
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, calls: () => calls, authHeaders };
}

describe("vercelRestClient token refresh (PM-50)", () => {
  it("refreshes the token once on a 403 invalidToken response and retries with the fresh token", async () => {
    const { baseUrl, calls, authHeaders } = await fakeVercelWithExpiringToken(1);
    let refreshCalls = 0;
    const client = vercelRestClient({
      project: "project-manager",
      token: "stale-token",
      baseUrl,
      refreshToken: async () => {
        refreshCalls++;
        return "fresh-token";
      },
    });

    const list = await client.listDeployments();

    expect(list).toEqual([]);
    expect(refreshCalls).toBe(1);
    expect(calls()).toBe(2);
    expect(authHeaders).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
  });

  it("refreshes only once and throws if the retried request still 403s invalidToken", async () => {
    const { baseUrl, calls } = await fakeVercelWithExpiringToken(2);
    let refreshCalls = 0;
    const client = vercelRestClient({
      project: "project-manager",
      token: "stale-token",
      baseUrl,
      refreshToken: async () => {
        refreshCalls++;
        return "still-stale-token";
      },
    });

    await expect(client.listDeployments()).rejects.toThrow(/403/);
    expect(refreshCalls).toBe(1);
    expect(calls()).toBe(2);
  });

  it("does not refresh on a 403 that is not an invalid-token error", async () => {
    server = createServer((_req, res) => {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { code: "forbidden", message: "no access to this team" } }));
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    let refreshCalls = 0;
    const client = vercelRestClient({
      project: "project-manager",
      token: "t",
      baseUrl: `http://127.0.0.1:${port}`,
      refreshToken: async () => {
        refreshCalls++;
        return "x";
      },
    });

    await expect(client.listDeployments()).rejects.toThrow(/403/);
    expect(refreshCalls).toBe(0);
  });
});
