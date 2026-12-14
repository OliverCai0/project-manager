/**
 * Real-Postgres concurrency test for claiming (PGlite is single-connection, so it can't race).
 * Runs when TEST_DATABASE_URL points at a disposable Postgres (CI service container / local Docker).
 */
import { apiTokens, createDb, type Db, generateToken } from "@pm/db";
import { MIGRATIONS_FOLDER } from "@pm/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "./app";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("claiming on real Postgres", () => {
  const pools: pg.Pool[] = [];
  let token = "";
  let appKey = "";

  beforeAll(async () => {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(pool);
    await migrate(drizzle({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    const db = createDb(url as string);
    const t = generateToken();
    await db.insert(apiTokens).values({
      name: `race-${Date.now()}`,
      principal: `runner:race-${Date.now()}`,
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: ["admin"],
    });
    token = t.token;
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it("20 concurrent claims over separate connections never double-assign", async () => {
    // Each "runner process" gets its own API instance and its own connection pool.
    const apis = Array.from({ length: 20 }, () => {
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      pools.push(pool);
      const db = drizzle({ client: pool }) as unknown as Db;
      return createApi({ getDb: () => db });
    });
    const req = (i: number, method: string, path: string, body?: unknown) =>
      (apis[i] as (typeof apis)[number]).request(`/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    appKey = `RACE${Math.floor(Math.random() * 1e5)}`;
    expect((await req(0, "POST", "/apps", { key: appKey, name: "race" })).status).toBe(201);
    await req(0, "PUT", "/settings/pause", { paused: false });
    for (let n = 0; n < 7; n++)
      await req(0, "POST", `/apps/${appKey}/issues`, { title: `r${n}`, state: "todo" });
    const runnerName = `race-${Date.now()}`;
    expect((await req(0, "POST", "/runners/heartbeat", { name: runnerName })).status).toBe(200);

    const results = await Promise.all(
      apis.map(async (_, i) => {
        const res = await req(i, "POST", "/runs/claim", { runnerName, appKeys: [appKey] });
        return (await res.json()) as { issue: { ref: string } | null };
      }),
    );
    const refs = results.map((r) => r.issue?.ref).filter(Boolean);
    expect(refs).toHaveLength(7);
    expect(new Set(refs).size).toBe(7);
  });
});
