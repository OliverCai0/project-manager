import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Db } from "./index";
import { MIGRATIONS_FOLDER } from "./paths";
import * as schema from "./schema";

export { MIGRATIONS_FOLDER };

/**
 * In-memory Postgres (PGlite) with all migrations applied.
 * Used by unit/integration tests so they exercise the real SQL migrations.
 */
export async function createTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return { db: db as unknown as Db, close: () => client.close() };
}
