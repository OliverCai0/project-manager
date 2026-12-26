import { ACTIVE_RUN_STATUSES, type RunStatus, type RunUsage } from "@pm/shared";

/** Run event row as serialized over the API/props boundary. */
export interface RunEventDto {
  id: number;
  runId: string;
  type: string;
  message: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

/** Run as returned by GET /runs/:id, dates serialized to ISO strings. */
export interface RunDto {
  id: string;
  status: RunStatus;
  agent: string;
  attempt: number;
  branch: string | null;
  prUrl: string | null;
  summary: string | null;
  error: string | null;
  runnerName: string | null;
  profile: string | null;
  model: string | null;
  /** Keyed by model name (PM-66); notional cost only — runs use the Claude subscription. */
  usage: RunUsage | null;
  issueRef: string;
  issueTitle: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export const isRunActive = (status: RunStatus): boolean =>
  (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/** Id to resume the stream from: the last event we already have. */
export const lastEventId = (events: RunEventDto[]): number =>
  events.length ? (events[events.length - 1]?.id ?? 0) : 0;

export const runStreamPath = (runId: string, after: number): string =>
  `/api/v1/runs/${runId}/events/stream?after=${after}`;

/**
 * Merge events arriving over SSE into the timeline. Reconnects can redeliver (the server resumes
 * from Last-Event-ID, the initial ?after= is older), so dedupe by id and keep ascending order.
 */
export function mergeEvents(existing: RunEventDto[], incoming: RunEventDto[]): RunEventDto[] {
  const seen = new Set(existing.map((e) => e.id));
  const fresh = incoming.filter((e) => !seen.has(e.id));
  if (!fresh.length) return existing;
  return [...existing, ...fresh].sort((a, b) => a.id - b.id);
}
