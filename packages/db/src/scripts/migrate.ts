import { migrate } from "drizzle-orm/neon-serverless/migrator";
import { getDb } from "../index";
import { MIGRATIONS_FOLDER } from "../paths";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set; skipping migrations");
    process.exit(1);
  }
  const db = getDb();
  // biome-ignore lint/suspicious/noExplicitAny: migrator expects the concrete neon driver type
  await migrate(db as any, { migrationsFolder: MIGRATIONS_FOLDER });
  console.log("migrations applied");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
