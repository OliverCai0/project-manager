/**
 * Fallback for the local model (PM-40): a one-shot `claude -p` call on the owner's subscription,
 * no tools, asked to produce the same IssueDraft JSON. Used only when the local model is
 * unavailable, blocked by the memory guard, or produced invalid output twice.
 */
import { CLAUDE_BIN, claudeEnv } from "../executors/claude-cli";
import { exec } from "../workspace/exec";
import { type ChatReply, ChatReplySchema } from "./chat-reply";
import { ISSUE_DRAFT_SYSTEM_PROMPT, type IssueDraft, IssueDraftSchema } from "./issue-draft";
import type { ChatMessage } from "./ollama-client";

export function buildFallbackPrompt(conversation: ChatMessage[]): string {
  const transcript = conversation.map((m) => `${m.role}: ${m.content}`).join("\n\n");
  return [
    ISSUE_DRAFT_SYSTEM_PROMPT,
    "",
    "## Conversation",
    transcript,
    "",
    "Respond with ONLY the JSON object, no prose, no markdown fences.",
  ].join("\n");
}

/** Strips a ```json ... ``` fence if the model wrapped its output despite being asked not to. */
export function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  if (isJson(candidate)) return candidate;
  // Models sometimes wrap the object in prose ("The board looks healthy… {…}"): fall back to the
  // LAST balanced top-level {...} that parses, since the instructions ask for it at the end.
  const objects = balancedObjects(candidate);
  for (let i = objects.length - 1; i >= 0; i--) {
    const o = objects[i] as string;
    if (isJson(o)) return o;
  }
  return candidate; // let the caller's JSON.parse report the original error
}

function isJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

/** Top-level `{...}` spans, brace-balanced and string-aware (braces inside strings don't count). */
function balancedObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"' && depth > 0) inString = true;
    else if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) out.push(text.slice(start, i + 1));
    }
  }
  return out;
}

export interface ClaudeFallbackDeps {
  exec?: typeof exec;
  timeoutMs?: number;
}

export async function draftIssueViaClaude(
  conversation: ChatMessage[],
  deps: ClaudeFallbackDeps = {},
): Promise<IssueDraft> {
  const run = deps.exec ?? exec;
  const r = await run(CLAUDE_BIN(), ["-p", buildFallbackPrompt(conversation), "--allowedTools", ""], {
    cwd: process.cwd(),
    env: await claudeEnv(),
    timeoutMs: deps.timeoutMs ?? 60_000,
  });
  if (r.code !== 0) {
    throw new Error(`claude -p fallback failed (exit ${r.code}): ${r.tail.slice(-500)}`);
  }
  const json = JSON.parse(extractJson(r.stdout));
  return IssueDraftSchema.parse(json);
}

/** Same fallback, for a chat reply (PM-42): the system prompt comes from `buildChatSystemPrompt`. */
export function buildChatFallbackPrompt(conversation: ChatMessage[], system: string): string {
  const transcript = conversation.map((m) => `${m.role}: ${m.content}`).join("\n\n");
  return [
    system,
    "",
    "## Conversation",
    transcript,
    "",
    "Respond with ONLY the JSON object, no prose, no markdown fences.",
  ].join("\n");
}

export async function chatReplyViaClaude(
  conversation: ChatMessage[],
  system: string,
  deps: ClaudeFallbackDeps = {},
): Promise<ChatReply> {
  const run = deps.exec ?? exec;
  const r = await run(
    CLAUDE_BIN(),
    ["-p", buildChatFallbackPrompt(conversation, system), "--allowedTools", ""],
    { cwd: process.cwd(), env: await claudeEnv(), timeoutMs: deps.timeoutMs ?? 60_000 },
  );
  if (r.code !== 0) {
    throw new Error(`claude -p fallback failed (exit ${r.code}): ${r.tail.slice(-500)}`);
  }
  const json = JSON.parse(extractJson(r.stdout));
  return ChatReplySchema.parse(json);
}
