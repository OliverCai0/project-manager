import type { ChatActionStatus, ChatThreadStatus, DraftStatus, IssueDraft, ProposedAction } from "@pm/shared";

/** A proposed action (PM-56) as returned by the API, dates serialized to ISO strings. */
export interface ChatActionDto {
  id: string;
  threadId: string;
  messageId: number;
  action: ProposedAction;
  status: ChatActionStatus;
  resultRef: string | null;
  resultSummary: string | null;
  executedBy: string | null;
  executedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Chat message as returned by the API, dates serialized to ISO strings. */
export interface ChatMessageDto {
  id: number;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  draft: IssueDraft | null;
  draftStatus: DraftStatus | null;
  draftIssueRef: string | null;
  actions: ChatActionDto[];
  createdBy: string;
  createdAt: string;
}

/** Chat thread as returned by the API, dates serialized to ISO strings. */
export interface ChatThreadDto {
  id: string;
  appKey: string;
  title: string | null;
  status: ChatThreadStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Id to resume the stream from: the last message we already have. */
export const lastMessageId = (messages: ChatMessageDto[]): number =>
  messages.length ? (messages[messages.length - 1]?.id ?? 0) : 0;

export const chatStreamPath = (threadId: string, after: number): string =>
  `/api/v1/chat/threads/${threadId}/messages/stream?after=${after}`;

/**
 * Merge messages arriving over SSE into the thread. Reconnects can redeliver (the server
 * resumes from Last-Event-ID, the initial ?after= is older), so dedupe by id and keep order.
 */
export function mergeMessages(existing: ChatMessageDto[], incoming: ChatMessageDto[]): ChatMessageDto[] {
  const seen = new Set(existing.map((m) => m.id));
  const fresh = incoming.filter((m) => !seen.has(m.id));
  if (!fresh.length) return existing;
  return [...existing, ...fresh].sort((a, b) => a.id - b.id);
}
