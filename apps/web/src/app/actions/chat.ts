"use server";

/**
 * Server actions for chat writes from the UI (PM-42). Server actions are public HTTP endpoints,
 * so every action re-checks the owner session; they call the same services as the API, so
 * validation and activity logging (actor = user:<login>) are identical.
 */
import {
  ApiError,
  confirmChatAction as confirmChatActionService,
  createChatThread,
  createIssueFromDraft as createIssueFromDraftService,
  postChatMessage,
  rejectChatAction as rejectChatActionService,
} from "@pm/api";
import { getDb } from "@pm/db";
import { CreateChatMessageInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

async function requireActor(): Promise<string> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  return `user:${login}`;
}

export async function createChatThreadAction(appKey: string): Promise<void> {
  const actor = await requireActor();
  const thread = await createChatThread(getDb(), actor, appKey, {});
  redirect(`/apps/${appKey}/chat/${thread.id}`);
}

export async function postMessageAction(threadId: string, content: string): Promise<{ error?: string }> {
  const actor = await requireActor();
  const parsed = CreateChatMessageInput.safeParse({ role: "user", content: content.trim() });
  if (!parsed.success) return { error: "Message can't be empty" };
  try {
    await postChatMessage(getDb(), actor, threadId, parsed.data);
    return {};
  } catch (err) {
    if (err instanceof ApiError) return { error: err.message };
    throw err;
  }
}

/** The owner confirms a proposed draft (AC: no issue is created without this). */
export async function createIssueFromDraftAction(
  threadId: string,
  messageId: number,
): Promise<{ error?: string; issueRef?: string }> {
  const actor = await requireActor();
  try {
    const result = await createIssueFromDraftService(getDb(), actor, threadId, messageId);
    return { issueRef: result.issue.ref };
  } catch (err) {
    if (err instanceof ApiError) return { error: err.message };
    throw err;
  }
}

/**
 * The owner confirms a proposed action (PM-56): nothing changes until this is called, and the
 * service itself is idempotent under concurrent confirms — exactly one execution either way.
 */
export async function confirmChatActionAction(
  actionId: string,
): Promise<{ error?: string; resultRef?: string | null; resultSummary?: string | null }> {
  const actor = await requireActor();
  try {
    const result = await confirmChatActionService(getDb(), actor, actionId);
    revalidatePath("/issues");
    if (result.action.resultRef) revalidatePath(`/issues/${result.action.resultRef}`);
    return { resultRef: result.action.resultRef, resultSummary: result.action.resultSummary };
  } catch (err) {
    if (err instanceof ApiError) return { error: err.message };
    throw err;
  }
}

/** The owner rejects a proposed action (PM-56): leaves all data unchanged. */
export async function rejectChatActionAction(actionId: string): Promise<{ error?: string }> {
  const actor = await requireActor();
  try {
    await rejectChatActionService(getDb(), actor, actionId);
    return {};
  } catch (err) {
    if (err instanceof ApiError) return { error: err.message };
    throw err;
  }
}
