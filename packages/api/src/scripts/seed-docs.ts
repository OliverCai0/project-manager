/**
 * Seed docs/product/*.md into the documents table (PM-33).
 *
 * Usage: DATABASE_URL=... pnpm --filter @pm/api seed:docs [-- --app PM --actor user:owner]
 * Idempotent: re-running with unchanged files creates no duplicates and no revisions.
 */
import { fileURLToPath } from "node:url";
import { createDb } from "@pm/db";
import { seedProductDocs } from "../seed-docs";

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const appKey = argValue("--app") ?? "PM";
  const actor = argValue("--actor") ?? "agent:seed";
  const docsDir = fileURLToPath(new URL("../../../../docs/product", import.meta.url));

  const results = await seedProductDocs(createDb(url), actor, appKey, docsDir);
  for (const r of results) console.log(`${r.created ? "created" : "updated"}  ${appKey}/${r.slug}`);
  console.log(`seeded ${results.length} documents into app ${appKey} as ${actor}`);
  process.exit(0); // the pg/neon pool keeps the event loop alive
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
