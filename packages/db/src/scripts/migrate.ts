/**
 * Apply SQL migrations. Runs in the Vercel build (see project buildCommand), in CI, and locally.
 *
 * Safety: Vercel *preview* builds skip migrations unless MIGRATE_ON_PREVIEW=true, because
 * previews share the production database until Neon branch-per-preview is enabled.
 */
import { Pool as NeonPool, neonConfig } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-serverless";
import { migrate as migrateNeon } from "drizzle-orm/neon-serverless/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import ws from "ws";
import { detectDriver } from "../index";
import { MIGRATIONS_FOLDER } from "../paths";

async function main() {
  if (process.env.VERCEL_ENV === "preview" && process.env.MIGRATE_ON_PREVIEW !== "true") {
    console.log("preview build: skipping migrations (set MIGRATE_ON_PREVIEW=true with Neon branching)");
    return;
  }
  // Prefer the direct (non-pooled) connection for DDL.
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set; cannot run migrations");

  if (detectDriver(url) === "pg") {
    const pool = new pg.Pool({ connectionString: url });
    try {
      await migratePg(drizzlePg({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    } finally {
      await pool.end();
    }
  } else {
    if (typeof WebSocket === "undefined") neonConfig.webSocketConstructor = ws;
    const pool = new NeonPool({ connectionString: url });
    try {
      await migrateNeon(drizzleNeon({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    } finally {
      await pool.end();
    }
  }
  console.log("migrations applied");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
