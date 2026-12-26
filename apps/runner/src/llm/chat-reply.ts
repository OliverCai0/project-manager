/**
 * Turns a chat thread's conversation into the assistant's next turn (PM-42): either a clarifying
 * question (no draft yet, `draft: null`) or a short reply plus a structured issue draft. Uses the
 * same local-model-first / `claude -p` fallback chain as PM-40's issue drafting.
 */
import type { RunUsage } from "@pm/sdk";
import { IssueDraftSchema, type ProposedAction } from "@pm/shared";
import { z } from "zod";
import { capMaxLength } from "./issue-draft";
import { type LocalClientDeps, type LocalModelConfig, memoryGuardProblem } from "./local";
import { type ChatMessage, chatStructured, type OllamaClientConfig, unloadModel } from "./ollama-client";

export const ChatReplySchema = z.object({
  message: z.string().min(1).max(5000),
  /** null while more information is needed from the owner — a clarifying question, not a draft. */
  draft: IssueDraftSchema.nullable(),
});
export type ChatReply = z.infer<typeof ChatReplySchema>;

/** JSON Schema handed to Ollama's `format` field for structured chat replies. */
export const CHAT_REPLY_JSON_SCHEMA = capMaxLength(z.toJSONSchema(ChatReplySchema));

export interface ChatContext {
  appKey: string;
  /** Accepted north-star doc body, if any (PM-48: only accepted docs enter prompts). */
  northStar?: string | null;
  openIssues: { ref: string; title: string }[];
}

/** Shared by the local model and the `claude -p` fallback. */
export function buildChatSystemPrompt(ctx: ChatContext): string {
  const issuesList = ctx.openIssues.length
    ? ctx.openIssues.map((i) => `- ${i.ref}: ${i.title}`).join("\n")
    : "(none)";
  return [
    `You are the in-app chat assistant for the "${ctx.appKey}" app.`,
    "Help the owner turn a request into a well-scoped issue. If the request is too vague to",
    "draft yet (no clear scope or no way to tell when it's done), ask ONE clarifying question",
    "and set draft to null. Once you have enough, set draft to a structured issue: a clear",
    "title, a one-paragraph description, specific testable acceptance criteria, a priority 0-4",
    "(0=none,1=urgent,2=high,3=medium,4=low), a riskLevel (low/medium/high), relevant labels,",
    'and dependencies — prefer an existing open issue\'s ref (e.g. "PM-12") when the request',
    "clearly depends on one. message is always a short chat reply: the question, or a one-line",
    "intro to the draft.",
    ctx.northStar ? `\n## North star\n${ctx.northStar.slice(0, 4000)}` : "",
    `\n## Open issues\n${issuesList}`,
    "\nOutput ONLY the JSON object — no prose, no markdown fences.",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface ChatReplyDeps
  extends Pick<LocalClientDeps, "fetchImpl" | "availableMemoryGb" | "isCodingRunActive"> {
  fallback: (conversation: ChatMessage[], system: string) => Promise<ChatReply>;
}

export type ChatReplySource = "claude_mcp" | "local" | "fallback";

export interface ChatReplyResult {
  /** `actions` is only ever set when source is "claude_mcp" (PM-56) — local/fallback only draft. */
  reply: ChatReply & { actions?: ProposedAction[] };
  source: ChatReplySource;
  model?: string;
  latencyMs?: number;
  /** Present when source is "fallback"/"local" after claude_mcp failed: why it wasn't used. */
  reason?: string;
  /** PM-66: only set for "claude_mcp"; logged, not persisted — chat isn't tied to a `runs` row. */
  usage?: RunUsage;
}

export async function draftChatReply(
  conversation: ChatMessage[],
  context: ChatContext,
  config: LocalModelConfig,
  deps: ChatReplyDeps,
): Promise<ChatReplyResult> {
  const system = buildChatSystemPrompt(context);
  const guardReason = await memoryGuardProblem(config, deps);
  if (guardReason) {
    return { reply: await deps.fallback(conversation, system), source: "fallback", reason: guardReason };
  }

  const ollamaConfig: OllamaClientConfig = { baseUrl: config.baseUrl, fetchImpl: deps.fetchImpl };
  const messages: ChatMessage[] = [{ role: "system", content: system }, ...conversation];
  let lastError = "";
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    let content: string;
    let latencyMs: number;
    try {
      const result = await chatStructured(
        ollamaConfig,
        config.model,
        messages,
        CHAT_REPLY_JSON_SCHEMA,
        config.keepAlive,
      );
      content = result.content;
      latencyMs = result.durationMs;
    } catch (err) {
      // Connection/HTTP failure means "unavailable" — fail fast rather than burn retries on it.
      lastError = `local model unavailable: ${err instanceof Error ? err.message : String(err)}`;
      break;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch (err) {
      lastError = `invalid JSON from local model: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    const parsed = ChatReplySchema.safeParse(parsedJson);
    if (parsed.success) {
      await unloadModel(ollamaConfig, config.model).catch(() => {});
      return { reply: parsed.data, source: "local", model: config.model, latencyMs };
    }
    lastError = `local model output failed schema validation: ${parsed.error.issues.map((i) => i.message).join("; ")}`;
  }

  await unloadModel(ollamaConfig, config.model).catch(() => {});
  return { reply: await deps.fallback(conversation, system), source: "fallback", reason: lastError };
}
