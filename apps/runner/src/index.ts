/**
 * Runner daemon entry point.
 *   pnpm --filter @pm/runner start          (see apps/runner/README.md for config + launchd)
 */
import { homedir } from "node:os";
import type { RunnerHeartbeatEventInput } from "@pm/sdk";
import { PmClient } from "@pm/sdk";
import { runChatPollLoop } from "./chat-poll";
import { cloudBoot } from "./cloud-boot";
import { loadConfig, validateConfig } from "./config";
import { runDirectorLoop, runDirectorOnce } from "./director";
import { claudeResolveConflicts } from "./executors/claude-conflict";
import { noopExecutor } from "./executors/noop";
import { IdlePowerOff, shutdownPowerOff } from "./idle-poweroff";
import { planNextIssuesViaClaudeMcp } from "./llm/director-plan";
import { DEFAULT_LOCAL_MODEL_CONFIG } from "./llm/local";
import { keepPrsOnce, runPrKeeperLoop } from "./pr-keeper";
import { ghCliKeeperClient } from "./pr-keeper-clients";
import { countOpenAgentPrs, ghCliGitHubClient, ghViewerLogin, vercelRestClient } from "./preview-clients";
import {
  openAgentPrGate,
  runPreviewSweepLoop,
  type SweepResult,
  sweepPreviews,
  triggerPreviewSweep,
} from "./preview-sweep";
import { runRunner } from "./runner";
import { ssmSecretProvider } from "./secrets";
import {
  checkForUpdate,
  gitSelfUpdate,
  pnpmSelfUpdateCommands,
  SELF_UPDATE_EXIT_CODE,
  throttle,
} from "./self-update";
import type { Executor, Logger } from "./types";
import type { PipelineDeps } from "./workspace/pipeline";

const log: Logger = {
  info: (msg, data) =>
    console.log(JSON.stringify({ t: new Date().toISOString(), level: "info", msg, ...data })),
  warn: (msg, data) =>
    console.warn(JSON.stringify({ t: new Date().toISOString(), level: "warn", msg, ...data })),
  error: (msg, data) =>
    console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg, ...data })),
};

async function loadExecutor(name: string, overrides: Partial<PipelineDeps> = {}): Promise<Executor> {
  if (name === "noop") return noopExecutor;
  // Later executors are loaded lazily so the noop runner has no extra requirements.
  const mod = await import(`./executors/${name}.ts`).catch(() => null);
  // Executors built on the shared pipeline (currently just "claude") expose a factory so the
  // caller can override pipeline deps (PM-68: onMerged); others just use their fixed default.
  if (typeof mod?.createClaudeExecutor === "function") return mod.createClaudeExecutor(overrides) as Executor;
  if (!mod?.default) throw new Error(`unknown executor: ${name}`);
  return mod.default as Executor;
}

async function main() {
  let config = loadConfig();
  // Cloud runner boot (PM-60): pull secrets from SSM into 0600 token files and set up the
  // dedicated GitHub push identity BEFORE validating config — the token files don't exist on a
  // fresh box until now. Then re-read config so the freshly written tokens are picked up.
  if (config.cloudMode) {
    try {
      await cloudBoot({
        config,
        provider: ssmSecretProvider({ region: process.env.AWS_REGION }),
        home: homedir(),
        log,
      });
    } catch (err) {
      log.error("cloud boot failed; not starting", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
    config = loadConfig();
  }
  const problems = validateConfig(config);
  if (problems.length) {
    for (const p of problems) log.error(`config: ${p}`);
    process.exit(1);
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

  // Events queued by loops outside the main claim loop, flushed with the next heartbeat (PM-68).
  const extraEvents: RunnerHeartbeatEventInput[] = [];
  // Runs the sweep (periodic or triggered) and queues any provisioning-failure reports it found
  // as runner events, so a check against the alerts API (PM-55) can fire on them.
  let sweepOnce: (() => Promise<SweepResult>) | undefined;
  let onMergedSweep: (() => Promise<void>) | undefined;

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
    sweepOnce = async () => {
      const result = await sweepPreviews({ vercel, github, log });
      for (const f of result.provisioningFailures) extraEvents.push({ type: "preview", message: f.message });
      return result;
    };
    onMergedSweep = () => triggerPreviewSweep({ sweep: sweepOnce as () => Promise<SweepResult>, log });
    void runPreviewSweepLoop({
      intervalMs: config.previewSweepIntervalMs,
      signal: controller.signal,
      log,
      sweep: sweepOnce,
    });
  }

  const executor = await loadExecutor(config.executor, { onMerged: onMergedSweep });
  log.info("checking executor", { executor: config.executor });
  if (executor.preflight) {
    const problem = await executor.preflight();
    if (problem) log.warn("executor preflight failed; the runner will wait and retry", { problem });
  }

  // PR keeper (PM-62): between coding runs, keep every open agent PR mergeable — update stale
  // branches, resolve conflicts, and auto-merge eligible ones (same gate as PM-25).
  if (config.prKeeperIntervalMs > 0) {
    const attempts = new Map<string, number>();
    log.info("pr keeper enabled", { intervalMs: config.prKeeperIntervalMs });
    void runPrKeeperLoop({
      intervalMs: config.prKeeperIntervalMs,
      signal: controller.signal,
      log,
      tick: () =>
        keepPrsOnce({
          github: ghCliKeeperClient(repoDir),
          api,
          log,
          repo: repoDir,
          workRoot: config.workRoot,
          attempts,
          resolveConflicts: (opts) => claudeResolveConflicts({ ...opts, log }),
          signal: controller.signal,
          onMerged: onMergedSweep,
        }),
    });
  }

  // Don't claim new work while the review backlog holds preview/Neon capacity.
  const openPrCheck =
    config.maxOpenPrs > 0
      ? openAgentPrGate({
          max: config.maxOpenPrs,
          count: countOpenAgentPrs(github, ghViewerLogin(repoDir)),
          log,
        })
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

  // Director/planner (PM-27): periodically proposes next issues and re-prioritizations (via
  // Claude on the same read-only MCP token as chat) and applies them deterministically, then
  // posts a daily digest on the MVP epic. An isolated loop, like chat and the preview sweep.
  if (config.directorIntervalMs > 0) {
    log.info("director enabled", {
      appKeys: config.appKeys,
      intervalMs: config.directorIntervalMs,
      maxNewIssuesPerRun: config.directorMaxNewIssuesPerRun,
    });
    void runDirectorLoop({
      intervalMs: config.directorIntervalMs,
      signal: controller.signal,
      log,
      run: async () => {
        let result: Awaited<ReturnType<typeof runDirectorOnce>> | undefined;
        for (const appKey of config.appKeys) {
          result = await runDirectorOnce({
            api,
            appKey,
            maxNewIssuesPerRun: config.directorMaxNewIssuesPerRun,
            epicRef: config.directorEpicRef || undefined,
            now: Date.now(),
            log,
            plan: (ctx) =>
              planNextIssuesViaClaudeMcp(
                ctx,
                config.directorMaxNewIssuesPerRun,
                config.apiUrl,
                config.chatMcpToken,
                config.workRoot,
              ),
          });
        }
        return (
          result ?? { createdRefs: [], reprioritizedRefs: [], digestPosted: false, skippedDuplicates: 0 }
        );
      },
    });
  }

  // Pick up merged runner changes between runs (PM-43): while idle, at most every
  // PM_SELF_UPDATE_INTERVAL_MS, fetch origin and update this checkout in place if it's safe.
  // `process.cwd()` is the dedicated checkout the daemon runs from (see README).
  const runSelfUpdateCheck = () =>
    checkForUpdate({
      git: gitSelfUpdate(process.cwd()),
      commands: pnpmSelfUpdateCommands(process.cwd(), controller.signal),
      log,
    });
  const throttledSelfUpdateCheck =
    config.selfUpdateIntervalMs > 0 ? throttle(runSelfUpdateCheck, config.selfUpdateIntervalMs) : undefined;
  // `force` (PM-57's "Update now" control) bypasses the normal throttle interval.
  const selfUpdate = throttledSelfUpdateCheck
    ? async (force?: boolean) => (await (force ? runSelfUpdateCheck() : throttledSelfUpdateCheck())).updated
    : undefined;

  // Idle auto-poweroff (PM-60): cloud boxes power themselves off after the idle window so an
  // idle GPU instance isn't billed; the control plane starts a fresh one when work returns.
  const idlePowerOff =
    config.cloudMode && config.idleShutdownMinutes > 0
      ? new IdlePowerOff({
          idleMs: config.idleShutdownMinutes * 60_000,
          powerOff: shutdownPowerOff(log),
          log,
        })
      : undefined;
  if (idlePowerOff) log.info("idle auto-poweroff enabled", { minutes: config.idleShutdownMinutes });

  const stats = await runRunner({
    config,
    api,
    executor,
    log,
    signal: controller.signal,
    openPrCheck,
    selfUpdate,
    idlePowerOff,
    extraEvents: () => extraEvents.splice(0, extraEvents.length),
  });
  process.exit(stats.restartForUpdate || stats.restartRequested ? SELF_UPDATE_EXIT_CODE : 0);
}

main().catch((err) => {
  log.error("fatal", { error: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
