/**
 * The runner main loop: heartbeat → (if not paused and has capacity) claim → supervise.
 * All API calls are wrapped with exponential backoff so outages never crash the daemon.
 */
import { backoffDelay, sleep } from "./backoff";
import type { RunnerConfig } from "./config";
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

      // Claim as many runs as there is capacity for.
      while (!paused && !signal.aborted && inFlight.size < config.maxConcurrent) {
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
        log.info("claimed", { run: claim.run.id, issue: claim.issue.ref, attempt: claim.run.attempt });
        const p = superviseRun({
          run: claim.run,
          issue: claim.issue,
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
