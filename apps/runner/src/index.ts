/**
 * Runner daemon entry point.
 *   pnpm --filter @pm/runner start          (see apps/runner/README.md for config + launchd)
 */
import { PmClient } from "@pm/sdk";
import { loadConfig, validateConfig } from "./config";
import { noopExecutor } from "./executors/noop";
import { runRunner } from "./runner";
import type { Executor, Logger } from "./types";

const log: Logger = {
  info: (msg, data) =>
    console.log(JSON.stringify({ t: new Date().toISOString(), level: "info", msg, ...data })),
  warn: (msg, data) =>
    console.warn(JSON.stringify({ t: new Date().toISOString(), level: "warn", msg, ...data })),
  error: (msg, data) =>
    console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg, ...data })),
};

async function loadExecutor(name: string): Promise<Executor> {
  if (name === "noop") return noopExecutor;
  // Later executors are loaded lazily so the noop runner has no extra requirements.
  const mod = await import(`./executors/${name}.ts`).catch(() => null);
  if (!mod?.default) throw new Error(`unknown executor: ${name}`);
  return mod.default as Executor;
}

async function main() {
  const config = loadConfig();
  const problems = validateConfig(config);
  if (problems.length) {
    for (const p of problems) log.error(`config: ${p}`);
    process.exit(1);
  }
  const executor = await loadExecutor(config.executor);
  log.info("checking executor", { executor: config.executor });
  if (executor.preflight) {
    const problem = await executor.preflight();
    if (problem) log.warn("executor preflight failed; the runner will wait and retry", { problem });
  }
  const api = new PmClient({ baseUrl: config.apiUrl, token: config.token });

  const controller = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      log.info(`received ${sig}, shutting down`);
      controller.abort();
    });
  }
  await runRunner({ config, api, executor, log, signal: controller.signal });
  process.exit(0);
}

main().catch((err) => {
  log.error("fatal", { error: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
