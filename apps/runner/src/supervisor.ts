/**
 * Supervises one run: keeps the lease alive, batches events, enforces abort on lost lease /
 * pause / shutdown, and always reports a final status.
 */
import type { Issue, ResolvedAgentProfile, Run, RunEventInput } from "@pm/sdk";
import type { RunnerConfig } from "./config";
import { keepAwake } from "./keep-awake";
import { beginCodingRun } from "./llm/active-run-tracker";
import type { ExecutionResult, Executor, Logger, RunnerApi } from "./types";

export interface SuperviseOptions {
  run: Run;
  issue: Issue;
  /** Execution profile resolved at claim time (PM-38). */
  profile?: ResolvedAgentProfile | null;
  config: RunnerConfig;
  api: RunnerApi;
  executor: Executor;
  log: Logger;
  /** Aborts when the whole runner shuts down. */
  shutdown: AbortSignal;
  flushIntervalMs?: number;
}

export async function superviseRun(opts: SuperviseOptions): Promise<ExecutionResult> {
  const { run, issue, config, api, log } = opts;
  const controller = new AbortController();
  const abort = (reason: string) => {
    if (!controller.signal.aborted) {
      log.warn("aborting run", { runId: run.id, reason });
      controller.abort(new Error(reason));
    }
  };
  const onShutdown = () => abort("runner shutting down");
  opts.shutdown.addEventListener("abort", onShutdown, { once: true });

  let branch: string | undefined;
  let buffer: RunEventInput[] = [];
  const flush = async () => {
    if (!buffer.length) return;
    const batch = buffer.slice(0, 200);
    buffer = buffer.slice(batch.length);
    try {
      await api.appendRunEvents(run.id, batch);
    } catch (err) {
      log.warn("failed to append events (dropping batch)", { error: String(err) });
    }
  };

  const heartbeat = async (status?: "running") => {
    try {
      const hb = await api.heartbeatRun(run.id, {
        ...(status ? { status } : {}),
        ...(branch ? { branch } : {}),
      });
      if (!hb.continue) abort("lease lost or run no longer active");
      else if (hb.paused) abort("runners paused by owner");
    } catch (err) {
      // Transient API failure: keep working; the 5-min lease tolerates several missed beats.
      log.warn("run heartbeat failed", { error: String(err) });
    }
  };

  const releaseAwake = keepAwake();
  const releaseCodingRun = beginCodingRun();
  await heartbeat("running");
  const hbTimer = setInterval(() => void heartbeat(), config.heartbeatIntervalMs);
  const flushTimer = setInterval(() => void flush(), opts.flushIntervalMs ?? 2000);

  let result: ExecutionResult;
  try {
    if (controller.signal.aborted) throw controller.signal.reason;
    result = await opts.executor({
      run,
      issue,
      profile: opts.profile ?? null,
      config,
      api,
      signal: controller.signal,
      log,
      emit: (e) => buffer.push(e),
      setBranch: (b) => {
        branch = b;
      },
    });
    // Anything interrupted by us (lease lost, pause, shutdown) is a cancellation, not an agent failure.
    if (controller.signal.aborted) {
      result = { status: "cancelled", error: String(controller.signal.reason?.message ?? "aborted") };
    }
  } catch (err) {
    result = controller.signal.aborted
      ? { status: "cancelled", error: String(controller.signal.reason?.message ?? "aborted") }
      : { status: "failed", error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearInterval(hbTimer);
    clearInterval(flushTimer);
    releaseAwake();
    releaseCodingRun();
    opts.shutdown.removeEventListener("abort", onShutdown);
  }

  buffer.push({
    type: "status",
    message: `run ${result.status}${result.error ? `: ${result.error}` : ""}`,
  });
  while (buffer.length) await flush();

  try {
    await api.finishRun(run.id, {
      status: result.status,
      summary: result.summary,
      error: result.error?.slice(0, 20_000),
      branch: result.branch ?? branch,
      prUrl: result.prUrl,
      usage: result.usage,
    });
  } catch (err) {
    log.error("failed to finish run (lease will expire and re-queue)", { runId: run.id, error: String(err) });
  }

  if (result.status === "succeeded") {
    try {
      await api.updateIssue(issue.ref, { state: result.nextIssueState ?? "in_review" });
      if (result.prUrl || result.summary) {
        await api.addComment(issue.ref, {
          body: [
            `**Run ${run.id.slice(0, 8)} succeeded** (attempt ${run.attempt})`,
            result.prUrl ? `PR: ${result.prUrl}` : "",
            result.summary ?? "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        });
      }
    } catch (err) {
      log.error("failed to update issue after success", { issue: issue.ref, error: String(err) });
    }
  }
  return result;
}
