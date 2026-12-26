import { createApi } from "@pm/api";
import { apiTokens, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { describe, expect, it } from "vitest";
import { PmApiError, PmClient } from "./index";

describe("PmClient against the real API (in-process)", () => {
  it("drives an issue lifecycle", async () => {
    const { db, close } = await createTestDb();
    const api = createApi({ getDb: () => db });
    const t = generateToken();
    await db.insert(apiTokens).values({
      name: "sdk",
      principal: "agent:sdk",
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: ["admin"],
    });

    const client = new PmClient({
      baseUrl: "http://test.local",
      token: t.token,
      fetch: async (input, init) => api.request(input as string, init),
    });

    expect((await client.me()).id).toBe("agent:sdk");
    await client.createApp({ key: "SDK", name: "SDK test" });
    const issue = await client.createIssue("SDK", { title: "Do the thing", state: "todo" });
    expect(issue.ref).toBe("SDK-1");
    await client.updateIssue(issue.ref, { state: "done" });
    expect((await client.listIssues("SDK", { state: ["done"] })).map((i) => i.ref)).toEqual(["SDK-1"]);
    await expect(client.getIssue("SDK-42")).rejects.toBeInstanceOf(PmApiError);
    await close();
  });

  it("passes the full filter set through to the API", async () => {
    const { db, close } = await createTestDb();
    const api = createApi({ getDb: () => db });
    const t = generateToken();
    await db.insert(apiTokens).values({
      name: "sdk-filter",
      principal: "agent:sdk",
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: ["admin"],
    });
    const requested: string[] = [];
    const client = new PmClient({
      baseUrl: "http://test.local",
      token: t.token,
      fetch: async (input, init) => {
        requested.push(input as string);
        return api.request(input as string, init);
      },
    });

    await client.createApp({ key: "SDKF", name: "SDK filter test" });
    const parent = await client.createIssue("SDKF", { title: "Search parent", state: "todo" });
    await client.createIssue("SDKF", {
      title: "Search child",
      state: "todo",
      priority: 2,
      riskLevel: "medium",
      labels: ["ui", "search"],
      assignee: "agent:sdk",
      parentRef: parent.ref,
    });

    const found = await client.listIssues("SDKF", {
      state: ["todo"],
      priority: 2,
      risk: "medium",
      label: ["ui", "search"],
      assignee: "agent:sdk",
      parent: parent.ref,
      q: "search child",
      limit: 10,
    });
    expect(found.map((i) => i.ref)).toEqual(["SDKF-2"]);
    expect(requested.at(-1)).toContain(
      "?state=todo&priority=2&risk=medium&label=ui&label=search" +
        "&assignee=agent%3Asdk&parent=SDKF-1&q=search+child&limit=10",
    );
    await close();
  });

  it("lists runs joined with their issue and runner", async () => {
    const { db, close } = await createTestDb();
    const api = createApi({ getDb: () => db });
    const runnerToken = generateToken();
    await db.insert(apiTokens).values({
      name: "runner",
      principal: "runner:mac",
      tokenHash: runnerToken.hash,
      prefix: runnerToken.prefix,
      scopes: ["admin"],
    });
    const client = new PmClient({
      baseUrl: "http://test.local",
      token: runnerToken.token,
      fetch: async (input, init) => api.request(input as string, init),
    });

    await client.createApp({ key: "SDKR", name: "SDK runs test" });
    const issue = await client.createIssue("SDKR", { title: "Do the thing", state: "todo" });
    await client.runnerHeartbeat({ name: "mac" });
    const claim = await client.claimRun({ runnerName: "mac", appKeys: ["SDKR"] });

    const runs = await client.listRuns({ issueRef: issue.ref });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: claim.run?.id,
      runnerName: "mac",
      issueRef: issue.ref,
      issueTitle: "Do the thing",
      status: "claimed",
    });
    await close();
  });
});
