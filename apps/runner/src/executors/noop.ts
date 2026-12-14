import type { Executor } from "../types";

/**
 * Smoke-test executor: proves the claim → heartbeat → events → finish loop end-to-end
 * without touching code. It FAILS the run on purpose (so the issue returns to `todo` instead
 * of being moved to review with no work done), unless PM_NOOP_SUCCEED=true.
 */
export const noopExecutor: Executor = async (ctx) => {
  ctx.emit({ type: "log", message: `noop executor picked up ${ctx.issue.ref}: ${ctx.issue.title}` });
  ctx.emit({ type: "status", message: "no work performed (executor=noop)" });
  if (process.env.PM_NOOP_SUCCEED === "true") {
    return { status: "succeeded", summary: "noop run (no changes)" };
  }
  return { status: "failed", error: "noop executor performs no work; configure PM_EXECUTOR=claude" };
};
