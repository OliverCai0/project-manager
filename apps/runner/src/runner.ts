/**
 * The runner main loop: heartbeat → (if not paused and has capacity) claim → supervise.
 * All API calls are wrapped with exponential backoff so outages never crash the daemon.
 */
import { backoffDelay, sleep } from "./backoff";
import type { RunnerConfig } from "./config";
import { memoryProblem } from "./resources";
import { superviseRun } from "./supervisor";
import type { Executor, Logger, RunnerApi } from "./types";

export interface RunnerOptions {
  config: RunnerConfig;
  api: RunnerApi;
  executor: Executor;
  log: Logger;
  /** Abort to stop the loop gracefully (in-flight runs are cancelled and reported). */
  signal: AbortSignal;
  /** Stop after this many loop iterations (tests). */
  maxIterations?: number;
  /** Returns a reason not to claim (e.g. low memory), or null. Defaults to a memory check. */
  resourceCheck?: () => Promise<string | null>;
  /** Returns a reason not to claim when too many agent PRs are already open (PM-45), or null. */
  openPrCheck?: () => Promise<string | null>;
}

export interface RunnerStats {
  iterations: number;
  claimed: number;
  finished: Record<string, number>;
  consecutiveFailures: number;
}

export async function runRunner(opts: RunnerOptions): Promise<RunnerStats> {
  const { config, api, log, signal } = opts;
  const stats: RunnerStats = { iterations: 0, claimed: 0, finished: {}, consecutiveFailures: 0 };
  const inFlight = new Set<Promise<unknown>>();
  let paused = false;
  let lastProblem: string | null = null;

  log.info("runner starting", {
    name: config.name,
    apps: config.appKeys,
    executor: config.executor,
    maxConcurrent: config.maxConcurrent,
  });

  while (!signal.aborted && (opts.maxIterations === undefined || stats.iterations < opts.maxIterations)) {
    stats.iterations++;
    try {
      const hb = await api.runnerHeartbeat({
        name: config.name,
        hostname: config.hostname,
        version: config.version,
        capabilities: [`executor:${config.executor}`, "os:darwin"],
      });
      if (hb.paused !== paused) log.info(hb.paused ? "paused by owner" : "resumed", { reason: hb.reason });
      paused = hb.paused;

      // Executor health (e.g. claude CLI logged in). Never claim work we can't do.
      let healthy = true;
      if (!paused && inFlight.size < config.maxConcurrent) {
        const resourceCheck = opts.resourceCheck ?? (() => memoryProblem(config.minAvailableGb));
        const problem =
          (await resourceCheck()) ??
          (opts.openPrCheck ? await opts.openPrCheck() : null) ??
          (opts.executor.preflight ? await opts.executor.preflight() : null);
        if (problem) {
          healthy = false;
          if (problem !== lastProblem) log.warn("not claiming new work", { problem });
        } else if (lastProblem) log.info("claiming again");
        lastProblem = problem;
      }

      // Claim as many runs as there is capacity for.
      while (healthy && !paused && !signal.aborted && inFlight.size < config.maxConcurrent) {
        const claim = await api.claimRun({
          runnerName: config.name,
          appKeys: config.appKeys,
          agent: config.agent,
        });
        if (claim.paused) {
          paused = true;
          break;
        }
        if (!claim.run || !claim.issue) break;
        stats.claimed++;
        log.info("claimed", {
          run: claim.run.id,
          issue: claim.issue.ref,
          attempt: claim.run.attempt,
          profile: claim.profile?.name,
          model: claim.profile?.model,
        });
        const p = superviseRun({
          run: claim.run,
          issue: claim.issue,
          profile: claim.profile ?? null,
          config,
          api,
          executor: opts.executor,
          log,
          shutdown: signal,
        })
          .then((r) => {
            stats.finished[r.status] = (stats.finished[r.status] ?? 0) + 1;
            log.info("run finished", {
              run: claim.run?.id,
              issue: claim.issue?.ref,
              status: r.status,
              pr: r.prUrl,
            });
          })
          .finally(() => inFlight.delete(p));
        inFlight.add(p);
      }
      stats.consecutiveFailures = 0;
    } catch (err) {
      stats.consecutiveFailures++;
      const delay = backoffDelay(stats.consecutiveFailures);
      log.warn("API unavailable, backing off", {
        error: err instanceof Error ? err.message : String(err),
        failures: stats.consecutiveFailures,
        delayMs: delay,
      });
      await sleep(delay, signal);
      continue;
    }
    await sleep(config.pollIntervalMs, signal);
  }

  if (inFlight.size) {
    log.info("waiting for in-flight runs to wind down", { count: inFlight.size });
    await Promise.allSettled([...inFlight]);
  }
  log.info("runner stopped", { ...stats });
  return stats;
}
