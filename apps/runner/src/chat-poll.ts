/**
 * Runner-side chat loop (PM-42): polls for a chat thread awaiting a reply, drafts the next turn
 * with the local model (falling back to `claude -p`), and posts it back. A thin, isolated loop —
 * mirrors `runPreviewSweepLoop`'s shape — so it can't interfere with the coding-run claim loop in
 * `runner.ts`; `memoryGuardProblem` (reused from PM-40) keeps the local model off whenever a
 * coding run is active or memory is tight, falling back to the subscription instead.
 */

import { type ChatContext, type ChatReplyResult, draftChatReply } from "./llm/chat-reply";
import { chatReplyViaClaude } from "./llm/claude-fallback";
import type { LocalModelConfig } from "./llm/local";
import type { ChatMessage } from "./llm/ollama-client";
import type { Logger, RunnerApi } from "./types";

export interface ChatPollOptions {
  api: RunnerApi;
  runnerName: string;
  appKeys: string[];
  modelConfig: LocalModelConfig;
  log: Logger;
  signal: AbortSignal;
  /** Fast cadence while any thread is UI-active (PM-42). Default 1.5s. */
  activeIntervalMs?: number;
  /** Normal cadence otherwise. Default 20s. */
  idleIntervalMs?: number;
  /** Stop after this many iterations (tests). */
  maxIterations?: number;
  /** Defaults to the local model (falling back to `claude -p`). Overridable for tests. */
  answer?: (conversation: ChatMessage[], context: ChatContext) => Promise<ChatReplyResult>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** North star (PM-48: only an *accepted* one enters prompts) + the app's open issues. */
async function buildContext(api: RunnerApi, appKey: string): Promise<ChatContext> {
  const [docs, openIssues] = await Promise.all([
    api.listDocuments(appKey, { kind: "north_star" }).catch(() => []),
    api
      .listIssues(appKey, { state: ["backlog", "todo", "in_progress", "in_review", "blocked"], limit: 50 })
      .catch(() => []),
  ]);
  const northStar = docs.find((d) => d.status === "accepted")?.body ?? null;
  return { appKey, northStar, openIssues: openIssues.map((i) => ({ ref: i.ref, title: i.title })) };
}

export async function runChatPollLoop(opts: ChatPollOptions): Promise<void> {
  const { api, log, signal } = opts;
  const activeIntervalMs = opts.activeIntervalMs ?? 1500;
  const idleIntervalMs = opts.idleIntervalMs ?? 20_000;
  const answer =
    opts.answer ??
    ((conversation: ChatMessage[], context: ChatContext) =>
      draftChatReply(conversation, context, opts.modelConfig, {
        fallback: (conv, system) => chatReplyViaClaude(conv, system),
      }));
  let iterations = 0;
  let lastError: string | null = null;

  while (!signal.aborted && (opts.maxIterations === undefined || iterations < opts.maxIterations)) {
    iterations++;
    let chatActive = false;
    try {
      const claim = await api.claimChatThread({ runnerName: opts.runnerName, appKeys: opts.appKeys });
      chatActive = claim.chatActive;
      if (lastError) log.info("chat poll recovered");
      lastError = null;

      if (claim.thread) {
        const context = await buildContext(api, claim.thread.appKey);
        const conversation: ChatMessage[] = claim.messages.map((m) => ({ role: m.role, content: m.content }));
        const result = await answer(conversation, context);
        log.info("answered chat thread", {
          thread: claim.thread.id,
          source: result.source,
          model: result.model,
          hasDraft: !!result.reply.draft,
        });
        await api.postChatMessage(claim.thread.id, {
          role: "assistant",
          content: result.reply.message,
          draft: result.reply.draft ?? undefined,
        });
        continue; // drain any backlog immediately, no sleep
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== lastError) log.warn("chat poll failed", { error: msg });
      lastError = msg;
    }
    await sleep(chatActive ? activeIntervalMs : idleIntervalMs, signal);
  }
}
