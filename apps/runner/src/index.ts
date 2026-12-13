/**
 * Runner daemon — placeholder (Phase 2).
 *
 * Planned responsibilities (see docs/product/roadmap.md):
 *  - register + heartbeat with the API (outbound HTTPS only)
 *  - claim ready runs with a lease
 *  - create a git worktree per run, launch the agent harness, stream events
 *  - run the pre-PR validation ladder (lint, typecheck, test, build) before opening a PR
 *
 * For now it only verifies connectivity:
 *   PM_API_URL=https://... PM_API_TOKEN=pm_... pnpm --filter @pm/runner dev
 */
import { PmClient } from "@pm/sdk";

async function main() {
  const baseUrl = process.env.PM_API_URL;
  const token = process.env.PM_API_TOKEN;
  if (!baseUrl || !token) {
    console.error("Set PM_API_URL and PM_API_TOKEN");
    process.exit(1);
  }
  const client = new PmClient({ baseUrl, token });
  const health = await client.health();
  const me = await client.me();
  console.log(`connected: api v${health.version} as ${me.id} (${me.scopes.join(",")})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
