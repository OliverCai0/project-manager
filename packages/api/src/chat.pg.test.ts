/**
 * Real-Postgres concurrency test for confirming a chat draft into an issue (PM-52). PGlite is
 * single-connection, so it can't race — see chat.test.ts for the sequential "confirming twice is
 * rejected" case. This exercises the actual race: two separate connections hitting
 * create-issue for the same draft at once.
 */
import { apiTokens, apps, createDb, type Db, generateToken } from "@pm/db";
import { MIGRATIONS_FOLDER } from "@pm/db/testing";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "./app";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("confirming a chat draft on real Postgres", () => {
  const pools: pg.Pool[] = [];
  let token = "";
  let runnerToken = "";
  let appKey = "";

  beforeAll(async () => {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(pool);
    await migrate(drizzle({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    const db = createDb(url as string);
    const t = generateToken();
    await db.insert(apiTokens).values({
      name: `chat-race-${Date.now()}`,
      principal: "user:owner",
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: ["admin"],
    });
    token = t.token;
    // Assistant messages (drafts) must come from a non-user principal — the runner answering chat.
    const r = generateToken();
    await db.insert(apiTokens).values({
      name: `chat-race-runner-${Date.now()}`,
      principal: "runner:chat-race",
      tokenHash: r.hash,
      prefix: r.prefix,
      scopes: ["read", "write"],
    });
    runnerToken = r.token;
  });

  afterAll(async () => {
    // This DB is shared with the critical E2E suite in CI, which picks the first app by key; don't
    // leave our app behind (cascade removes its issues/threads).
    if (appKey)
      await createDb(url as string)
        .delete(apps)
        .where(eq(apps.key, appKey));
    await Promise.all(pools.map((p) => p.end()));
  });

  it("two concurrent create-issue calls for the same draft create exactly one issue", async () => {
    // Each "client" gets its own API instance and its own connection, like two browser tabs.
    const apis = Array.from({ length: 2 }, () => {
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      pools.push(pool);
      const db = drizzle({ client: pool }) as unknown as Db;
      return createApi({ getDb: () => db });
    });
    const req = (i: number, method: string, path: string, body?: unknown, bearer = token) =>
      (apis[i] as (typeof apis)[number]).request(`/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    appKey = `RCHAT${Math.floor(Math.random() * 1e5)}`;
    expect((await req(0, "POST", "/apps", { key: appKey, name: "chat race" })).status).toBe(201);
    const thread = (await (await req(0, "POST", `/apps/${appKey}/chat/threads`, {})).json()) as {
      id: string;
    };
    const postedRes = await req(
      0,
      "POST",
      `/chat/threads/${thread.id}/messages`,
      {
        role: "assistant",
        content: "here's a draft",
        draft: {
          title: "Add dark mode toggle",
          description: "Let the owner switch themes from the nav bar.",
          acceptanceCriteria: ["A toggle in the nav switches the theme"],
          priority: 3,
          riskLevel: "low",
          labels: [],
          dependencies: [],
        },
      },
      runnerToken,
    );
    expect(postedRes.status).toBe(201);
    const posted = (await postedRes.json()) as { id: number };

    const results = await Promise.all(
      apis.map(async (_, i) => {
        const res = await req(i, "POST", `/chat/threads/${thread.id}/messages/${posted.id}/create-issue`, {});
        const body = (await res.json()) as { issue?: { ref: string } };
        return { status: res.status, body };
      }),
    );

    const succeeded = results.filter((r) => r.status === 201);
    const conflicted = results.filter((r) => r.status === 409);
    expect(succeeded).toHaveLength(1);
    expect(conflicted).toHaveLength(1);

    const issuesRes = await req(0, "GET", `/apps/${appKey}/issues`);
    const issues = ((await issuesRes.json()) as { issues: Array<{ ref: string }> }).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]?.ref).toBe(succeeded[0]?.body.issue?.ref);
  });
});
