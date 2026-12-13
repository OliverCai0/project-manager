import { createHash, randomBytes } from "node:crypto";
import { Pool as NeonPool, neonConfig } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-serverless";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import ws from "ws";
import * as schema from "./schema";

export * from "./schema";
export { schema };

/** Driver-agnostic database type (Neon in prod, node-postgres locally/CI, PGlite in unit tests). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export type DbDriver = "neon" | "pg";

/**
 * Neon's serverless driver speaks WebSockets and only works against Neon.
 * Plain Postgres (local Docker, CI service containers) needs node-postgres.
 * Override with DATABASE_DRIVER=neon|pg.
 */
export function detectDriver(url: string, override = process.env.DATABASE_DRIVER): DbDriver {
  if (override === "neon" || override === "pg") return override;
  const host = new URL(url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "postgres"
    ? "pg"
    : "neon";
}

let cached: Db | undefined;

/**
 * Lazily create the pooled client. Lazy so that `next build` does not require
 * DATABASE_URL. Both pools support interactive transactions.
 */
export function getDb(): Db {
  if (cached) return cached;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  cached = createDb(url);
  return cached;
}

export function createDb(url: string): Db {
  if (detectDriver(url) === "pg") {
    return drizzlePg({ client: new pg.Pool({ connectionString: url }), schema }) as unknown as Db;
  }
  if (typeof WebSocket === "undefined") neonConfig.webSocketConstructor = ws;
  return drizzleNeon({ client: new NeonPool({ connectionString: url }), schema }) as unknown as Db;
}

// ---------- API token helpers ----------

const TOKEN_PREFIX = "pm_";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateToken(): { token: string; hash: string; prefix: string } {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token), prefix: token.slice(0, 10) };
}
