/**
 * Real-Postgres concurrency test for confirming a proposed action (PM-56), mirroring
 * `runs.pg.test.ts` (PGlite is single-connection, so it can't race). Two near-simultaneous
 * Confirm clicks on the same action must execute the underlying mutation exactly once.
 */
import { apiTokens, createDb, type Db, generateToken } from "@pm/db";
import { MIGRATIONS_FOLDER } from "@pm/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "./app";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("confirming a proposed action on real Postgres", () => {
  const pools: pg.Pool[] = [];
  let owner = "";
  let agent = "";

  beforeAll(async () => {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(pool);
    await migrate(drizzle({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    const db = createDb(url as string);
    for (const [name, principal, scopes] of [
      [`race-owner-${Date.now()}`, "user:race-owner", ["admin"]],
      [`race-agent-${Date.now()}`, "agent:race", ["read", "write"]],
    ] as const) {
      const t = generateToken();
      await db
        .insert(apiTokens)
        .values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes: [...scopes] });
      if (principal.startsWith("user:")) owner = t.token;
      else agent = t.token;
    }
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it("20 concurrent confirms of the same action execute the mutation exactly once", async () => {
    const apis = Array.from({ length: 20 }, () => {
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      pools.push(pool);
      const db = drizzle({ client: pool }) as unknown as Db;
      return createApi({ getDb: () => db });
    });
    const req = (i: number, method: string, path: string, token: string, body?: unknown) =>
      (apis[i] as (typeof apis)[number]).request(`/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    const appKey = `RACE${Math.floor(Math.random() * 1e5)}`;
    expect((await req(0, "POST", "/apps", owner, { key: appKey, name: "race" })).status).toBe(201);
    const issueRes = await req(0, "POST", `/apps/${appKey}/issues`, owner, { title: "race target" });
    const ref = ((await issueRes.json()) as { ref: string }).ref;

    const threadRes = await req(0, "POST", `/apps/${appKey}/chat/threads`, agent, {});
    const threadId = ((await threadRes.json()) as { id: string }).id;
    const msgRes = await req(0, "POST", `/chat/threads/${threadId}/messages`, agent, {
      role: "assistant",
      content: "propose a change",
      actions: [{ kind: "update_issue", ref, fields: { priority: 1 } }],
    });
    const actionId = ((await msgRes.json()) as { actions: { id: string }[] }).actions[0]?.id as string;

    const results = await Promise.all(
      apis.map(async (_, i) => {
        const res = await req(i, "POST", `/chat/actions/${actionId}/confirm`, owner);
        return (await res.json()) as { alreadyExecuted: boolean; action: { status: string } };
      }),
    );
    const firstExecutions = results.filter((r) => r.alreadyExecuted === false);
    expect(firstExecutions).toHaveLength(1); // exactly one caller actually ran the mutation
    expect(results.every((r) => r.action.status === "executed")).toBe(true);

    // The update itself only applied once — priority didn't get re-set or diverge.
    const issue = await req(0, "GET", `/issues/${ref}`, owner);
    expect(((await issue.json()) as { priority: number }).priority).toBe(1);
  });
});
