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

    const child = await client.createIssue("SDK", {
      title: "Polish the gadget",
      description: "Needs a shinier finish",
      state: "todo",
      priority: 2,
      riskLevel: "medium",
      labels: ["ui", "polish"],
      parentRef: issue.ref,
      assignee: "agent:sdk",
    });
    const filtered = await client.listIssues("SDK", {
      state: ["todo"],
      priority: 2,
      risk: "medium",
      label: ["ui", "polish"],
      assignee: "agent:sdk",
      parent: issue.ref,
      q: "gadget",
    });
    expect(filtered.map((i) => i.ref)).toEqual([child.ref]);
    expect(await client.listIssues("SDK", { q: "nonexistentword" })).toEqual([]);

    await expect(client.getIssue("SDK-42")).rejects.toBeInstanceOf(PmApiError);
    await close();
  });
});
