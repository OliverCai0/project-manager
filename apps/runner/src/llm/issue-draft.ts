/**
 * The structured output a model (local or `claude -p`) produces when turning a conversation
 * into an issue draft (PM-40). The schema itself lives in `@pm/shared` (`IssueDraftSchema`) so
 * the runner and the chat API (PM-42, which persists and validates these drafts) can't drift;
 * this module adds the Ollama-specific JSON Schema encoding and the drafting system prompt.
 */
import { IssueDraftSchema } from "@pm/shared";
import { z } from "zod";

export { type IssueDraft, IssueDraftSchema, toCreateIssueInput } from "@pm/shared";

/**
 * Ollama (llama.cpp) compiles `format` into a GBNF grammar with a bounded string-repetition
 * rule per `maxLength`; past roughly ~1000 it fails with "failed to parse grammar" instead of
 * just being slow. The real `IssueDraftSchema` keeps its generous limits for validation —
 * only the hint sent to Ollama needs capping.
 */
export const OLLAMA_MAX_LENGTH_CAP = 1000;

/** Shared with chat-reply.ts (PM-42), whose JSON schema nests this same `IssueDraftSchema`. */
// biome-ignore lint/suspicious/noExplicitAny: walking an arbitrary JSON Schema tree
export function capMaxLength(node: any): any {
  if (Array.isArray(node)) return node.map(capMaxLength);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] =
        k === "maxLength" && typeof v === "number" && v > OLLAMA_MAX_LENGTH_CAP
          ? OLLAMA_MAX_LENGTH_CAP
          : capMaxLength(v);
    }
    return out;
  }
  return node;
}

/** JSON Schema handed to Ollama's `format` field for structured outputs. */
export const ISSUE_DRAFT_JSON_SCHEMA = capMaxLength(z.toJSONSchema(IssueDraftSchema));

/** Shared by the local model, the eval script, and the `claude -p` fallback (PM-40). */
export const ISSUE_DRAFT_SYSTEM_PROMPT = [
  "You turn a short chat conversation into a structured software issue draft.",
  "Read the conversation and produce a draft with a clear title, a one-paragraph description,",
  "a list of specific, testable acceptance criteria (not vague statements), a priority 0-4",
  "(0=none,1=urgent,2=high,3=medium,4=low), a riskLevel (low/medium/high), relevant labels,",
  "and any dependencies the conversation mentions (as free-text references, or an empty list).",
  "Output ONLY the JSON object — no prose, no markdown fences.",
].join(" ");
