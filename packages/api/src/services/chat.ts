/**
 * Chat threads (PM-42): the owner talks to an assistant per app; the assistant (run by the Mac
 * runner, PM-40/PM-41) asks clarifying questions or proposes a structured issue draft. Nothing
 * is created until the owner confirms via `createIssueFromDraft` — see that function for the
 * confirmation gate.
 */
import {
  apps,
  type ChatAction,
  type ChatMessage,
  type ChatThread,
  chatActions,
  chatMessages,
  chatThreads,
  type Db,
  issues,
} from "@pm/db";
import {
  CHAT_ACTIVE_WINDOW_MS,
  type ClaimChatThreadInput,
  type CreateChatMessageInput,
  type CreateChatThreadInput,
  type ProposedAction,
  parseIssueRef,
  type SetChatThreadActiveInput,
  toCreateIssueInput,
} from "@pm/shared";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { ApiError, badRequest, conflict, notFound } from "../errors";
import { getAppByKey } from "./apps";
import { addComment, addDependency, createIssue, type IssueDto, resolveIssue, updateIssue } from "./issues";
import { setPauseState } from "./runs";

export type ChatThreadDto = ChatThread & { appKey: string };
export type ChatActionDto = ChatAction;
export type ChatMessageDto = ChatMessage & { actions: ChatActionDto[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toThreadDto(thread: ChatThread, appKey: string): ChatThreadDto {
  return { ...thread, appKey };
}

export async function createChatThread(
  db: Db,
  actor: string,
  appKey: string,
  input: CreateChatThreadInput,
): Promise<ChatThreadDto> {
  const app = await getAppByKey(db, appKey);
  const [thread] = await db
    .insert(chatThreads)
    .values({ appId: app.id, title: input.title, createdBy: actor })
    .returning();
  if (!thread) throw new Error("insert failed");
  return toThreadDto(thread, app.key);
}

export async function listChatThreads(db: Db, appKey: string): Promise<ChatThreadDto[]> {
  const app = await getAppByKey(db, appKey);
  const rows = await db
    .select()
    .from(chatThreads)
    .where(eq(chatThreads.appId, app.id))
    .orderBy(desc(chatThreads.updatedAt));
  return rows.map((t) => toThreadDto(t, app.key));
}

/** Resolve a thread by id (no app key needed — flat resource, like a run). */
export async function getChatThread(db: Db, id: string): Promise<ChatThreadDto> {
  if (!UUID_RE.test(id)) throw badRequest(`Invalid chat thread id: ${id}`);
  const [row] = await db
    .select({ thread: chatThreads, appKey: apps.key })
    .from(chatThreads)
    .innerJoin(apps, eq(apps.id, chatThreads.appId))
    .where(eq(chatThreads.id, id))
    .limit(1);
  if (!row) throw notFound(`Chat thread ${id}`);
  return toThreadDto(row.thread, row.appKey);
}

/** Attach each message's proposed actions (PM-56), in a single extra query. */
async function attachActions(db: Db, messages: ChatMessage[]): Promise<ChatMessageDto[]> {
  if (!messages.length) return [];
  const ids = messages.map((m) => m.id);
  const rows = await db
    .select()
    .from(chatActions)
    .where(inArray(chatActions.messageId, ids))
    .orderBy(asc(chatActions.createdAt));
  const byMessage = new Map<number, ChatActionDto[]>();
  for (const row of rows) {
    const list = byMessage.get(row.messageId) ?? [];
    list.push(row);
    byMessage.set(row.messageId, list);
  }
  return messages.map((m) => ({ ...m, actions: byMessage.get(m.id) ?? [] }));
}

export async function listChatMessages(
  db: Db,
  threadId: string,
  afterId = 0,
  limit = 500,
): Promise<ChatMessageDto[]> {
  await getChatThread(db, threadId); // 404 for unknown thread
  const rows = await db
    .select()
    .from(chatMessages)
    .where(and(eq(chatMessages.threadId, threadId), gt(chatMessages.id, afterId)))
    .orderBy(asc(chatMessages.id))
    .limit(limit);
  return attachActions(db, rows);
}

/**
 * Post one message. A `user` message can only come from the owner (a `user:` principal) and
 * marks the thread `awaiting_reply`; an `assistant` message can only come from an agent/runner
 * principal and clears that status. Only an assistant message may carry a draft or proposed
 * actions (PM-56) — structured changes the owner must separately confirm via `confirmChatAction`.
 */
export async function postChatMessage(
  db: Db,
  actor: string,
  threadId: string,
  input: CreateChatMessageInput,
): Promise<ChatMessageDto> {
  const thread = await getChatThread(db, threadId);
  const isOwner = actor.startsWith("user:");
  if (input.role === "user" && !isOwner) {
    throw new ApiError(403, "forbidden", "Only the owner can post a user message");
  }
  if (input.role === "assistant" && isOwner) {
    throw new ApiError(403, "forbidden", "Only an agent/runner principal can post an assistant message");
  }
  if (input.role === "user" && input.draft) {
    throw badRequest("Only an assistant message can carry a draft");
  }
  if (input.role === "user" && input.actions?.length) {
    throw badRequest("Only an assistant message can carry proposed actions");
  }

  return db.transaction(async (tx) => {
    const [message] = await tx
      .insert(chatMessages)
      .values({
        threadId: thread.id,
        role: input.role,
        content: input.content,
        draft: input.draft ?? null,
        draftStatus: input.draft ? "proposed" : null,
        createdBy: actor,
      })
      .returning();
    if (!message) throw new Error("insert failed");
    await tx
      .update(chatThreads)
      .set({
        status: input.role === "user" ? "awaiting_reply" : "idle",
        answeringUntil: null,
      })
      .where(eq(chatThreads.id, thread.id));
    let actions: ChatActionDto[] = [];
    if (input.actions?.length) {
      actions = await tx
        .insert(chatActions)
        .values(
          input.actions.map((action) => ({
            threadId: thread.id,
            messageId: message.id,
            action,
            createdBy: actor,
          })),
        )
        .returning();
    }
    return { ...message, actions };
  });
}

/** The UI calls this while its chat panel is open/closed; drives the runner's poll cadence. */
export async function setChatThreadActive(
  db: Db,
  threadId: string,
  input: SetChatThreadActiveInput,
): Promise<ChatThreadDto> {
  const thread = await getChatThread(db, threadId);
  const [updated] = await db
    .update(chatThreads)
    .set({ uiActiveAt: input.active ? new Date() : null })
    .where(eq(chatThreads.id, thread.id))
    .returning();
  if (!updated) throw notFound(`Chat thread ${threadId}`);
  return toThreadDto(updated, thread.appKey);
}

export interface ClaimChatResult {
  thread: ChatThreadDto | null;
  /** Full conversation so far, oldest first. */
  messages: ChatMessageDto[];
  /** True if any thread across these apps is UI-active right now (PM-42): poll fast while true. */
  chatActive: boolean;
}

/**
 * Claim the oldest thread awaiting a reply across the given apps, for a runner to answer.
 * Mirrors `claimRun`'s locking: `FOR UPDATE SKIP LOCKED` so two runners never answer the same
 * thread, plus a short lease (`answeringUntil`) so a runner that dies mid-answer doesn't strand
 * the thread — another claim picks it up once the lease expires.
 */
export async function claimChatThread(db: Db, input: ClaimChatThreadInput): Promise<ClaimChatResult> {
  const appRows = await db
    .select({ id: apps.id, key: apps.key })
    .from(apps)
    .where(inArray(apps.key, input.appKeys));
  const appIds = appRows.map((a) => a.id);
  if (!appIds.length) return { thread: null, messages: [], chatActive: false };

  const activeSince = new Date(Date.now() - CHAT_ACTIVE_WINDOW_MS);
  const [activeRow] = await db
    .select({ n: sql<number>`count(*)` })
    .from(chatThreads)
    .where(and(inArray(chatThreads.appId, appIds), gt(chatThreads.uiActiveAt, activeSince)));
  const chatActive = (activeRow?.n ?? 0) > 0;

  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(chatThreads)
      .where(
        and(
          inArray(chatThreads.appId, appIds),
          eq(chatThreads.status, "awaiting_reply"),
          or(isNull(chatThreads.answeringUntil), lt(chatThreads.answeringUntil, new Date())),
        ),
      )
      .orderBy(asc(chatThreads.updatedAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return null;
    const [updated] = await tx
      .update(chatThreads)
      .set({ answeringUntil: new Date(Date.now() + 60_000) })
      .where(eq(chatThreads.id, row.id))
      .returning();
    return updated ?? row;
  });

  if (!claimed) return { thread: null, messages: [], chatActive };
  const appKey = appRows.find((a) => a.id === claimed.appId)?.key ?? "";
  const rows = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.threadId, claimed.id))
    .orderBy(asc(chatMessages.id));
  const messages = await attachActions(db, rows);
  return { thread: toThreadDto(claimed, appKey), messages, chatActive };
}

/** Exact ref match, else an exact (case-insensitive) title match within the same app. */
async function findExistingIssueRef(db: Db, appId: string, ref: string): Promise<IssueDto | null> {
  if (parseIssueRef(ref)) {
    const issue = await resolveIssue(db, ref).catch(() => null);
    if (issue && issue.appId === appId) return issue;
  }
  const [row] = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.appId, appId), sql`lower(${issues.title}) = lower(${ref})`))
    .limit(1);
  return row ? resolveIssue(db, row.id) : null;
}

/**
 * The owner confirms a proposed draft: creates the issue via the same service used everywhere
 * else (so numbering, validation and the `issue.created` activity entry are identical), then
 * best-effort resolves the draft's free-text dependency mentions against existing issues in the
 * app. Restricted to the owner (a `user:` principal) — this is the one action in the chat flow
 * that actually creates something, so it is the confirmation gate the acceptance criteria require.
 *
 * Two near-simultaneous calls for the same draft must create exactly one issue. We claim the
 * draft with a conditional update (`draftStatus='proposed' -> 'created'`) inside the same
 * transaction as the issue insert; only the caller whose UPDATE actually matches a row (i.e. the
 * first to commit) proceeds, the other sees 0 rows affected and gets a 409.
 */
export async function createIssueFromDraft(
  db: Db,
  actor: string,
  threadId: string,
  messageId: number,
): Promise<{ issue: IssueDto; dependenciesAdded: string[]; dependenciesUnresolved: string[] }> {
  if (!actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", "Only the owner can create an issue from a draft");
  }
  const thread = await getChatThread(db, threadId);
  const [message] = await db
    .select()
    .from(chatMessages)
    .where(and(eq(chatMessages.id, messageId), eq(chatMessages.threadId, thread.id)))
    .limit(1);
  if (!message) throw notFound(`Chat message ${messageId}`);
  if (message.role !== "assistant" || !message.draft) throw badRequest("Message has no draft to create");
  if (message.draftStatus !== "proposed") throw conflict(`Draft is already ${message.draftStatus}`);

  const draft = message.draft;

  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(chatMessages)
      .set({ draftStatus: "created" })
      .where(and(eq(chatMessages.id, message.id), eq(chatMessages.draftStatus, "proposed")))
      .returning({ id: chatMessages.id });
    if (!claimed) throw conflict("Draft is already created");

    const issue = await createIssue(tx, actor, thread.appKey, toCreateIssueInput(draft));

    const dependenciesAdded: string[] = [];
    const dependenciesUnresolved: string[] = [];
    const added = new Set<string>();
    for (const dep of draft.dependencies) {
      const blocker = await findExistingIssueRef(tx, thread.appId, dep);
      if (!blocker || blocker.id === issue.id) {
        dependenciesUnresolved.push(dep);
        continue;
      }
      if (added.has(blocker.ref)) continue; // multiple mentions (ref + title) resolving to the same issue
      added.add(blocker.ref);
      await addDependency(tx, actor, issue.ref, blocker.ref);
      dependenciesAdded.push(blocker.ref);
    }

    await tx.update(chatMessages).set({ draftIssueRef: issue.ref }).where(eq(chatMessages.id, message.id));

    return { issue, dependenciesAdded, dependenciesUnresolved };
  });
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Runs the real mutation behind a proposed action, via the exact services used everywhere else. */
async function executeProposedAction(
  tx: Tx,
  actor: string,
  threadAppKey: string,
  action: ProposedAction,
): Promise<{ ref?: string; summary: string }> {
  switch (action.kind) {
    case "update_issue": {
      const issue = await updateIssue(tx, actor, action.ref, action.fields);
      return { ref: issue.ref, summary: `Updated ${issue.ref}` };
    }
    case "add_comment": {
      await addComment(tx, actor, action.ref, { body: action.body });
      return { ref: action.ref, summary: `Commented on ${action.ref}` };
    }
    case "create_issue": {
      const issue = await createIssue(tx, actor, threadAppKey, toCreateIssueInput(action.draft));
      return { ref: issue.ref, summary: `Created ${issue.ref}` };
    }
    case "reset_attempts": {
      const issue = await resolveIssue(tx, action.ref);
      const unblock = issue.state === "blocked";
      await updateIssue(tx, actor, action.ref, {
        attemptCount: 0,
        infraCancelCount: 0,
        ...(unblock ? { state: "todo" as const, assignee: null } : {}),
      });
      const infraNote =
        issue.infraCancelCount > 0 ? ` and infra cancels (${issue.infraCancelCount} → 0)` : "";
      await addComment(tx, actor, action.ref, {
        body: `Owner reset runner attempts (${issue.attemptCount} → 0)${infraNote}${
          unblock ? " and moved the issue from blocked back to todo" : ""
        } via chat.`,
      });
      return { ref: action.ref, summary: `Reset attempts on ${action.ref}` };
    }
    case "set_runner_pause": {
      const state = await setPauseState(tx, actor, { paused: action.paused, reason: action.reason });
      return {
        summary: state.paused
          ? `Paused runners${state.reason ? `: ${state.reason}` : ""}`
          : "Resumed runners",
      };
    }
  }
}

export interface ConfirmActionResult {
  action: ChatActionDto;
  /** True when this call found the action already executed (e.g. a concurrent click) and did
   * nothing further — same outcome, no duplicate mutation. */
  alreadyExecuted: boolean;
}

/**
 * The owner confirms a proposed action (PM-56). Restricted to a `user:` principal, like
 * `createIssueFromDraft`. The claim (flip `proposed` → `executed`) and the real mutation run in
 * one transaction: a second, concurrent confirm blocks on the row lock, then finds `status` is no
 * longer `proposed` and returns the already-executed row instead of running the mutation again —
 * so confirming an action executes it exactly once no matter how many times it's clicked.
 */
export async function confirmChatAction(
  db: Db,
  actor: string,
  actionId: string,
): Promise<ConfirmActionResult> {
  if (!actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", "Only the owner can confirm a proposed action");
  }
  if (!UUID_RE.test(actionId)) throw badRequest(`Invalid action id: ${actionId}`);

  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(chatActions)
      .set({ status: "executed", executedBy: actor, executedAt: new Date() })
      .where(and(eq(chatActions.id, actionId), eq(chatActions.status, "proposed")))
      .returning();

    if (!claimed) {
      const [existing] = await tx.select().from(chatActions).where(eq(chatActions.id, actionId)).limit(1);
      if (!existing) throw notFound(`Proposed action ${actionId}`);
      if (existing.status === "rejected") throw conflict("This proposal was already rejected");
      return { action: existing, alreadyExecuted: true };
    }

    const thread = await getChatThread(tx, claimed.threadId);
    const outcome = await executeProposedAction(tx, actor, thread.appKey, claimed.action);
    const [updated] = await tx
      .update(chatActions)
      .set({ resultRef: outcome.ref ?? null, resultSummary: outcome.summary })
      .where(eq(chatActions.id, claimed.id))
      .returning();
    return { action: updated ?? claimed, alreadyExecuted: false };
  });
}

/** The owner rejects a proposed action (PM-56): leaves all data unchanged. Idempotent. */
export async function rejectChatAction(db: Db, actor: string, actionId: string): Promise<ChatActionDto> {
  if (!actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", "Only the owner can reject a proposed action");
  }
  if (!UUID_RE.test(actionId)) throw badRequest(`Invalid action id: ${actionId}`);

  return db.transaction(async (tx) => {
    const [rejected] = await tx
      .update(chatActions)
      .set({ status: "rejected", executedBy: actor, executedAt: new Date() })
      .where(and(eq(chatActions.id, actionId), eq(chatActions.status, "proposed")))
      .returning();
    if (rejected) return rejected;

    const [existing] = await tx.select().from(chatActions).where(eq(chatActions.id, actionId)).limit(1);
    if (!existing) throw notFound(`Proposed action ${actionId}`);
    if (existing.status === "executed") throw conflict("This proposal was already executed");
    return existing; // already rejected
  });
}
