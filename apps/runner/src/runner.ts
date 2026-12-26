/**
 * The runner main loop: heartbeat → (if not paused and has capacity) claim → supervise.
 * All API calls are wrapped with exponential backoff so outages never crash the daemon.
 */
import type { RunnerCommand, RunnerHeartbeatEventInput, RunnerStats as RunnerResourceStats } from "@pm/sdk";
import { backoffDelay, sleep } from "./backoff";
import type { RunnerConfig } from "./config";
import type { IdlePowerOff } from "./idle-poweroff";
import { isInfraError } from "./outcome";
import { collectResourceStats, memoryProblem } from "./resources";
import { superviseRun } from "./supervisor";
import type { Executor, Logger, RunnerApi } from "./types";

/** Backoff range for consecutive infra cancellations (stalls, transport/auth errors) (PM-46). */
const INFRA_BACKOFF_BASE_MS = 2 * 60_000;
const INFRA_BACKOFF_MAX_MS = 30 * 60_000;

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
  /** Resource snapshot sent with each heartbeat (PM-36). Defaults to the real OS stats. */
  collectStats?: () => Promise<Omit<RunnerResourceStats, "activeRuns">>;
  /** Backoff range for consecutive infra cancellations (PM-46). Default 2min → 30min. */
  infraBackoffMs?: { base: number; max: number };
  /**
   * Checks for (and applies) a runner self-update (PM-43). Only ever called while no run is in
   * flight. Returns true when an update was applied — the loop stops immediately so the caller
   * can exit and let launchd restart the daemon on the new code. `force` (PM-57, the owner's
   * "Update now" control) bypasses the normal throttle interval.
   */
  selfUpdate?: (force?: boolean) => Promise<boolean>;
  /**
   * Drains and returns events queued by loops outside the main claim loop (PM-68: the preview
   * sweep's provisioning-failure reports), to be sent with the next heartbeat alongside the
   * gate-problem events already tracked here.
   */
  extraEvents?: () => RunnerHeartbeatEventInput[];
  /**
   * Idle auto-poweroff (PM-60, cloud mode only). Called once per loop iteration with whether any
   * run is in flight; a busy tick resets its timer and an idle tick past the window powers the
   * box off. When it reports the poweroff fired, the loop stops so the process can exit.
   */
  idlePowerOff?: IdlePowerOff;
}

export interface RunnerStats {
  iterations: number;
  claimed: number;
  finished: Record<string, number>;
  consecutiveFailures: number;
  /** Consecutive runs cancelled for an infra reason (stall, transport/auth error) (PM-46). */
  consecutiveInfraCancels: number;
  /** Set when the loop stopped because a self-update was applied (PM-43); the caller should exit. */
  restartForUpdate?: boolean;
  /** Set when the loop stopped because the owner requested a restart (PM-57); the caller should exit. */
  restartRequested?: boolean;
  /** Set when the loop stopped because idle auto-poweroff fired (PM-60); the box is shutting down. */
  poweredOff?: boolean;
}

export async function runRunner(opts: RunnerOptions): Promise<RunnerStats> {
  const { config, api, log, signal } = opts;
  const stats: RunnerStats = {
    iterations: 0,
    claimed: 0,
    finished: {},
    consecutiveFailures: 0,
    consecutiveInfraCancels: 0,
  };
  const inFlight = new Set<Promise<unknown>>();
  const infraBackoff = opts.infraBackoffMs ?? { base: INFRA_BACKOFF_BASE_MS, max: INFRA_BACKOFF_MAX_MS };
  let paused = false;
  /** Owner-requested (PM-57): finish in-flight work, claim nothing new. Authoritative server state. */
  let draining = false;
  let lastProblem: string | null = null;
  /** Last outcome of the combined gate check (PM-36/PM-57); reported with the next heartbeat. */
  let lastPreflightProblem: string | null = null;
  /** Set after an infra cancellation; claiming resumes (and re-checks memory, PM-31) once past it. */
  let infraBackoffUntil = 0;
  /** A command just received and not yet acknowledged; sent with the next heartbeat (PM-57). */
  let pendingAck: RunnerCommand | null = null;
  /** A restart was requested (PM-57); applied once idle, same as a self-update restart. */
  let restartRequested = false;
  /** "Update now" (PM-57): bypasses the normal self-update throttle on the next idle check. */
  let updateNowRequested = false;
  /** Gate-problem changes queued to report as structured events (PM-57); sent with the next heartbeat. */
  let pendingEvents: RunnerHeartbeatEventInput[] = [];

  log.info("runner starting", {
    name: config.name,
    apps: config.appKeys,
    executor: config.executor,
    maxConcurrent: config.maxConcurrent,
  });

  while (!signal.aborted && (opts.maxIterations === undefined || stats.iterations < opts.maxIterations)) {
    stats.iterations++;

    // Idle auto-poweroff (PM-60, cloud mode): a run in flight keeps the box alive; an idle box
    // past the window powers itself off and the loop stops. Checked every iteration so a busy
    // tick reliably resets the timer.
    if (opts.idlePowerOff && (await opts.idlePowerOff.check(inFlight.size > 0))) {
      stats.poweredOff = true;
      log.info("idle auto-poweroff fired; stopping loop");
      break;
    }

    // Remote restart (PM-57) and self-update (PM-43) only ever run while truly idle (no run in
    // flight at all, not just below maxConcurrent) — swapping the checkout or exiting mid-run
    // would corrupt a running worktree. A requested restart only stops the loop once its
    // acknowledgement has actually been sent (pendingAck cleared), so the owner's UI reliably
    // sees it acked rather than the process exiting first.
    if (inFlight.size === 0) {
      if (restartRequested && pendingAck === null) {
        stats.restartRequested = true;
        log.info("restart requested; stopping so the process can restart");
        break;
      }
      if (opts.selfUpdate) {
        let updated = false;
        try {
          updated = await opts.selfUpdate(updateNowRequested);
        } catch (err) {
          log.warn("self-update check threw", { error: err instanceof Error ? err.message : String(err) });
        }
        updateNowRequested = false;
        if (updated) {
          stats.restartForUpdate = true;
          log.info("self-update applied; stopping so the process can restart");
          break;
        }
      }
    }

    try {
      const resourceStats = await (opts.collectStats ?? collectResourceStats)();
      const events = [...pendingEvents, ...(opts.extraEvents ? opts.extraEvents() : [])];
      const hb = await api.runnerHeartbeat({
        name: config.name,
        hostname: config.hostname,
        version: config.version,
        capabilities: [`executor:${config.executor}`, "os:darwin"],
        stats: { ...resourceStats, activeRuns: inFlight.size },
        lastPreflightProblem,
        ack: pendingAck ?? undefined,
        events: events.length ? events : undefined,
      });
      pendingAck = null;
      pendingEvents = [];
      if (hb.paused !== paused) log.info(hb.paused ? "paused by owner" : "resumed", { reason: hb.reason });
      paused = hb.paused;
      const nowDraining = hb.draining ?? false;
      if (nowDraining !== draining) {
        log.info(
          nowDraining ? "draining: finishing in-flight work, claiming nothing new" : "resumed claiming",
        );
      }
      draining = nowDraining;
      if (hb.command) {
        if (hb.command.type === "restart") restartRequested = true;
        else if (hb.command.type === "update_now") updateNowRequested = true;
        log.info("command received", { command: hb.command.type });
        pendingAck = hb.command.type;
      }

      // Executor health (e.g. claude CLI logged in). Never claim work we can't do.
      let healthy = true;
      if (inFlight.size < config.maxConcurrent) {
        const resourceCheck = opts.resourceCheck ?? (() => memoryProblem(config.minAvailableGb));
        const infraBackoffRemaining = infraBackoffUntil - Date.now();
        // PM-31 guard: once the infra backoff window elapses, memory (and the other gates) is
        // re-checked before the next claim, exactly like any other iteration.
        const earlyProblem =
          (paused ? "paused by owner" : null) ??
          (infraBackoffRemaining > 0
            ? `backing off ${Math.ceil(infraBackoffRemaining / 1000)}s after ${stats.consecutiveInfraCancels} consecutive infra cancellation(s)`
            : null) ??
          (await resourceCheck()) ??
          (opts.openPrCheck ? await opts.openPrCheck() : null);
        // Only run preflight when nothing earlier already found a problem.
        const preflightRan =
          earlyProblem === null && opts.executor.preflight ? await opts.executor.preflight() : undefined;
        const problem = earlyProblem ?? preflightRan ?? null;
        // Reported with the next heartbeat (PM-36/PM-57): covers every gate, not just preflight.
        lastPreflightProblem = problem;
        if (problem) {
          healthy = false;
          if (problem !== lastProblem) {
            log.warn("not claiming new work", { problem });
            pendingEvents.push({ type: "gate", message: problem });
          }
        } else if (lastProblem) log.info("claiming again");
        lastProblem = problem;
      }

      // Claim as many runs as there is capacity for.
      while (
        healthy &&
        !paused &&
        !draining &&
        !restartRequested &&
        !signal.aborted &&
        inFlight.size < config.maxConcurrent
      ) {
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
            if (r.status === "cancelled" && isInfraError(r.error ?? "")) {
              stats.consecutiveInfraCancels++;
              const delay = backoffDelay(stats.consecutiveInfraCancels, infraBackoff.base, infraBackoff.max);
              infraBackoffUntil = Date.now() + delay;
              log.warn("infra cancellation; backing off before claiming again", {
                issue: claim.issue?.ref,
                error: r.error,
                delayMs: delay,
                consecutive: stats.consecutiveInfraCancels,
              });
            } else {
              stats.consecutiveInfraCancels = 0;
            }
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
