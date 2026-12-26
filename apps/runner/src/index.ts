/**
 * Runner daemon entry point.
 *   pnpm --filter @pm/runner start          (see apps/runner/README.md for config + launchd)
 */
import { PmClient } from "@pm/sdk";
import { runChatPollLoop } from "./chat-poll";
import { loadConfig, validateConfig } from "./config";
import { noopExecutor } from "./executors/noop";
import { DEFAULT_LOCAL_MODEL_CONFIG } from "./llm/local";
import { countOpenAgentPrs, ghCliGitHubClient, vercelRestClient } from "./preview-clients";
import { openAgentPrGate, runPreviewSweepLoop, sweepPreviews } from "./preview-sweep";
import { runRunner } from "./runner";
import {
  checkForUpdate,
  gitSelfUpdate,
  pnpmSelfUpdateCommands,
  SELF_UPDATE_EXIT_CODE,
  throttle,
} from "./self-update";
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

  // PM-45: gh runs in a checkout of the repo; fall back to this checkout (the runner itself
  // lives in the repo it manages).
  const repoDir = config.repos[config.appKeys[0] ?? ""] ?? process.cwd();
  const github = ghCliGitHubClient(repoDir);

  // Periodic sweep of stale preview deployments (frees their Neon branches) + failing status
  // for errored previews of open PRs.
  if (config.previewSweepIntervalMs > 0 && config.vercelProject) {
    const vercel = vercelRestClient({
      project: config.vercelProject,
      team: config.vercelTeam || undefined,
    });
    log.info("preview sweep enabled", {
      project: config.vercelProject,
      intervalMs: config.previewSweepIntervalMs,
    });
    void runPreviewSweepLoop({
      intervalMs: config.previewSweepIntervalMs,
      signal: controller.signal,
      log,
      sweep: () => sweepPreviews({ vercel, github, log }),
    });
  }

  // Don't claim new work while the review backlog holds preview/Neon capacity.
  const openPrCheck =
    config.maxOpenPrs > 0
      ? openAgentPrGate({ max: config.maxOpenPrs, count: countOpenAgentPrs(github), log })
      : undefined;

  // Chat (PM-42): an isolated loop, separate from the coding-run claim loop above, so a slow
  // local-model call never delays heartbeats or claims. memoryGuardProblem (PM-40) keeps it off
  // the local model whenever a coding run is active or memory is tight.
  if (config.chatEnabled) {
    log.info("chat poll enabled", { appKeys: config.appKeys, ollamaUrl: config.ollamaUrl });
    void runChatPollLoop({
      api,
      runnerName: config.name,
      appKeys: config.appKeys,
      modelConfig: { ...DEFAULT_LOCAL_MODEL_CONFIG, baseUrl: config.ollamaUrl },
      log,
      signal: controller.signal,
      activeIntervalMs: config.chatPollActiveMs,
      idleIntervalMs: config.chatPollIdleMs,
      apiUrl: config.apiUrl,
      chatMcpToken: config.chatMcpToken,
      workRoot: config.workRoot,
    });
  }

  // Pick up merged runner changes between runs (PM-43): while idle, at most every
  // PM_SELF_UPDATE_INTERVAL_MS, fetch origin and update this checkout in place if it's safe.
  // `process.cwd()` is the dedicated checkout the daemon runs from (see README).
  const selfUpdateCheck =
    config.selfUpdateIntervalMs > 0
      ? throttle(
          () =>
            checkForUpdate({
              git: gitSelfUpdate(process.cwd()),
              commands: pnpmSelfUpdateCommands(process.cwd(), controller.signal),
              log,
            }),
          config.selfUpdateIntervalMs,
        )
      : undefined;
  const selfUpdate = selfUpdateCheck ? async () => (await selfUpdateCheck()).updated : undefined;

  const stats = await runRunner({
    config,
    api,
    executor,
    log,
    signal: controller.signal,
    openPrCheck,
    selfUpdate,
  });
  process.exit(stats.restartForUpdate ? SELF_UPDATE_EXIT_CODE : 0);
}

main().catch((err) => {
  log.error("fatal", { error: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
