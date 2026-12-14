import type { IssueState, RiskLevel, RunStatus } from "@pm/shared";

export const STATE_STYLE: Record<IssueState, string> = {
  backlog: "bg-neutral-800 text-neutral-400",
  todo: "bg-neutral-700 text-neutral-200",
  in_progress: "bg-amber-950 text-amber-300",
  in_review: "bg-violet-950 text-violet-300",
  blocked: "bg-red-950 text-red-300",
  done: "bg-emerald-950 text-emerald-300",
  cancelled: "bg-neutral-900 text-neutral-500 line-through",
};

export const RUN_STATUS_STYLE: Record<RunStatus, string> = {
  claimed: "bg-amber-950 text-amber-300",
  running: "bg-sky-950 text-sky-300",
  succeeded: "bg-emerald-950 text-emerald-300",
  failed: "bg-red-950 text-red-300",
  cancelled: "bg-neutral-900 text-neutral-500",
  expired: "bg-red-950/60 text-red-400",
};

export const RISK_STYLE: Record<RiskLevel, string> = {
  low: "text-neutral-400",
  medium: "text-amber-300",
  high: "text-red-300",
};

export const PRIORITY_LABEL = ["—", "Urgent", "High", "Medium", "Low"] as const;

export function stateLabel(state: IssueState): string {
  return state.replace("_", " ");
}

/** Stable, timezone-explicit timestamp for server rendering. */
export function formatTime(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** "agent:claude-code" → { kind: "agent", name: "claude-code" } */
export function parseActor(actor: string): { kind: string; name: string } {
  const i = actor.indexOf(":");
  return i === -1 ? { kind: "unknown", name: actor } : { kind: actor.slice(0, i), name: actor.slice(i + 1) };
}
