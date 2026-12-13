import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { detectDriver, generateToken, hashToken } from "./index";
import { createTestDb } from "./testing";

describe("migrations", () => {
  it("apply cleanly to an empty database", async () => {
    const { db, close } = await createTestDb();
    const res = await db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public' order by 1`,
    );
    const names = (res as unknown as { rows: { table_name: string }[] }).rows.map((r) => r.table_name);
    expect(names).toEqual(
      expect.arrayContaining(["activity", "api_tokens", "apps", "comments", "issue_dependencies", "issues"]),
    );
    await close();
  });
});

describe("driver detection", () => {
  it("uses node-postgres for local/CI Postgres and Neon otherwise", () => {
    expect(detectDriver("postgres://u:p@localhost:5432/db", "")).toBe("pg");
    expect(detectDriver("postgres://u:p@127.0.0.1:5432/db", "")).toBe("pg");
    expect(detectDriver("postgres://u:p@ep-x-pooler.us-east-1.aws.neon.tech/db", "")).toBe("neon");
    expect(detectDriver("postgres://u:p@ep-x.aws.neon.tech/db", "pg")).toBe("pg");
  });
});

describe("tokens", () => {
  it("hashes deterministically and never stores plaintext", () => {
    const { token, hash, prefix } = generateToken();
    expect(token.startsWith("pm_")).toBe(true);
    expect(hash).toBe(hashToken(token));
    expect(hash).not.toContain(token);
    expect(token.startsWith(prefix)).toBe(true);
  });
});
