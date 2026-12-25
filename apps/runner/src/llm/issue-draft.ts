/**
 * The structured output a model (local or `claude -p`) produces when turning a conversation
 * into an issue draft (PM-40). Richer than `CreateIssueInput` (array criteria/dependencies,
 * which read better in a chat UI) — `toCreateIssueInput` flattens it to what the API accepts;
 * dependencies are applied separately via `add_dependency` once the issue exists.
 */
import { CreateIssueInput, Priority, RiskLevel } from "@pm/shared";
import { z } from "zod";

export const IssueDraftSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().min(1).max(100_000),
  acceptanceCriteria: z.array(z.string().min(1).max(2000)).min(1).max(20),
  priority: Priority,
  riskLevel: RiskLevel,
  labels: z.array(z.string().min(1).max(50)).max(20).default([]),
  dependencies: z.array(z.string().min(1).max(200)).max(20).default([]),
});
export type IssueDraft = z.infer<typeof IssueDraftSchema>;

/**
 * Ollama (llama.cpp) compiles `format` into a GBNF grammar with a bounded string-repetition
 * rule per `maxLength`; past roughly ~1000 it fails with "failed to parse grammar" instead of
 * just being slow. The real `IssueDraftSchema` keeps its generous limits for validation —
 * only the hint sent to Ollama needs capping.
 */
const OLLAMA_MAX_LENGTH_CAP = 1000;

// biome-ignore lint/suspicious/noExplicitAny: walking an arbitrary JSON Schema tree
function capMaxLength(node: any): any {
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

export function toCreateIssueInput(draft: IssueDraft): CreateIssueInput {
  return CreateIssueInput.parse({
    title: draft.title,
    description: draft.description,
    acceptanceCriteria: draft.acceptanceCriteria.map((c) => `- ${c}`).join("\n"),
    priority: draft.priority,
    riskLevel: draft.riskLevel,
    labels: draft.labels,
  });
}
