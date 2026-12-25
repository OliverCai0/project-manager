"use server";

/**
 * Server actions for chat writes from the UI (PM-42). Server actions are public HTTP endpoints,
 * so every action re-checks the owner session; they call the same services as the API, so
 * validation and activity logging (actor = user:<login>) are identical.
 */
import {
  ApiError,
  createChatThread,
  createIssueFromDraft as createIssueFromDraftService,
  postChatMessage,
} from "@pm/api";
import { getDb } from "@pm/db";
import { CreateChatMessageInput } from "@pm/shared";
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
