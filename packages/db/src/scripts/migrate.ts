/**
 * Apply SQL migrations. Runs in the Vercel build (see project buildCommand) and locally.
 *
 * Safety: Vercel *preview* builds skip migrations unless MIGRATE_ON_PREVIEW=true, because
 * previews share the production database until Neon branch-per-preview is enabled.
 */
import { neonConfig, Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { migrate } from "drizzle-orm/neon-serverless/migrator";
import ws from "ws";
import { MIGRATIONS_FOLDER } from "../paths";

async function main() {
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv === "preview" && process.env.MIGRATE_ON_PREVIEW !== "true") {
    console.log("preview build: skipping migrations (set MIGRATE_ON_PREVIEW=true with Neon branching)");
    return;
  }
  // Prefer the direct (non-pooled) connection for DDL.
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set; cannot run migrations");

  if (typeof WebSocket === "undefined") neonConfig.webSocketConstructor = ws;
  const pool = new Pool({ connectionString: url });
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
    console.log("migrations applied");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
