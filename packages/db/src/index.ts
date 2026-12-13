import { createHash, randomBytes } from "node:crypto";
import { neonConfig, Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import ws from "ws";
import * as schema from "./schema";

export * from "./schema";
export { schema };

/** Driver-agnostic database type (Neon in prod, PGlite in tests). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let cached: Db | undefined;

/**
 * Lazily create the Neon (websocket Pool) client. Lazy so that `next build`
 * does not require DATABASE_URL. Pool supports interactive transactions.
 */
export function getDb(): Db {
  if (cached) return cached;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  if (typeof WebSocket === "undefined") neonConfig.webSocketConstructor = ws;
  const pool = new Pool({ connectionString: url });
  cached = drizzle({ client: pool, schema }) as unknown as Db;
  return cached;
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
