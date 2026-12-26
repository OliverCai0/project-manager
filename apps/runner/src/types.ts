import type { Issue, PmClient, ResolvedAgentProfile, Run, RunEventInput, RunUsage } from "@pm/sdk";
import type { RunnerConfig } from "./config";

/** The subset of the SDK the runner uses (makes the loop testable with a fake). */
export type RunnerApi = Pick<
  PmClient,
  | "runnerHeartbeat"
  | "claimRun"
  | "heartbeatRun"
  | "appendRunEvents"
  | "finishRun"
  | "addRunUsage"
  | "getIssue"
  | "updateIssue"
  | "addComment"
  | "listComments"
  | "listDocuments"
  | "getDocument"
  | "listIssues"
  | "claimChatThread"
  | "postChatMessage"
  | "createIssue"
  | "addDependency"
  | "listRuns"
>;

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface RunContext {
  run: Run;
  issue: Issue;
  config: RunnerConfig;
  api: RunnerApi;
  /** Execution profile resolved at claim time (PM-38): model, time limit, extra tool denials. */
  profile?: ResolvedAgentProfile | null;
  /** Aborted when the lease is lost, the runner is paused, or it is shutting down. */
  signal: AbortSignal;
  /** Buffered; flushed to the API periodically and at the end. */
  emit(event: RunEventInput): void;
  /** Report the working branch (sent with the next heartbeat). */
  setBranch(branch: string): void;
  log: Logger;
}

export interface ExecutionResult {
  status: "succeeded" | "failed" | "cancelled";
  summary?: string;
  error?: string;
  branch?: string;
  prUrl?: string;
  usage?: RunUsage;
  /** Issue state to set after a successful run (default: in_review). */
  nextIssueState?: "in_review" | "done";
  /** Set when a failure after the agent produced changes preserved its work (PM-49). */
  preservedBranch?: string;
}

export type Executor = ((ctx: RunContext) => Promise<ExecutionResult>) & {
  /** Optional health check run before each claim; returns a problem description or null. */
  preflight?: () => Promise<string | null>;
};
