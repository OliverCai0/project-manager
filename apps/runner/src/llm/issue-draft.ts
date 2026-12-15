/**
 * Chat → structured issue draft (PM-40). A small local model (or the claude fallback) turns an
 * in-app conversation into this draft; it maps 1:1 onto CreateIssueInput, with `dependencies`
 * kept separate because dependencies are created via their own endpoint.
 */
import { CreateIssueInput } from "@pm/shared";
import { z } from "zod";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export const IssueDraft = z.object({
  title: z.string().min(1).max(300),
  description: z.string().min(1).max(5000),
  /** Each criterion must be independently verifiable (testable). */
  acceptanceCriteria: z.array(z.string().min(1).max(500)).min(1).max(12),
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear convention, same as the API). */
  priority: z.number().int().min(0).max(4),
  riskLevel: z.enum(["low", "medium", "high"]),
  labels: z.array(z.string().min(1).max(50)).max(10),
  /** Issue refs like "PM-12" the conversation names as blockers. */
  dependencies: z.array(z.string().min(1).max(50)).max(10),
});
export type IssueDraft = z.infer<typeof IssueDraft>;

/** JSON schema passed to Ollama structured outputs (`format`) and shown to the claude fallback. */
export const ISSUE_DRAFT_JSON_SCHEMA = z.toJSONSchema(IssueDraft);

/** The draft must produce a valid API input; throws if it cannot. */
export function draftToCreateIssueInput(draft: IssueDraft): CreateIssueInput {
  return CreateIssueInput.parse({
    title: draft.title,
    description: draft.description,
    acceptanceCriteria: draft.acceptanceCriteria.map((c) => `- ${c}`).join("\n"),
    priority: draft.priority,
    riskLevel: draft.riskLevel,
    labels: draft.labels,
  });
}

export const ISSUE_DRAFT_SYSTEM_PROMPT = [
  "You turn a conversation between a user and an assistant into ONE structured issue draft for a task tracker.",
  "Respond with a single JSON object and nothing else. Fields:",
  '- title: imperative, specific, ≤300 chars (e.g. "Add rate limiting to the public API").',
  "- description: short markdown stating the problem, the agreed approach, and any constraints from the conversation. Do not invent requirements that were not discussed.",
  '- acceptanceCriteria: 2–6 criteria, each independently verifiable by a test or a concrete observation. Avoid vague criteria like "works correctly".',
  "- priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low. Use what the conversation implies; default 3.",
  "- riskLevel: low | medium | high, by blast radius of the change (data loss, auth, migrations, protected paths → higher).",
  '- labels: 0–5 short lowercase tags (e.g. "ui", "runner", "api").',
  '- dependencies: issue refs like "PM-12" that the conversation explicitly names as blockers; otherwise [].',
].join("\n");

export function renderTranscript(chat: ChatMessage[]): string {
  return chat.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n");
}

/** Messages for the Ollama chat API (structured output enforces the schema). */
export function buildDraftMessages(chat: ChatMessage[]): ChatMessage[] {
  return [
    { role: "system", content: ISSUE_DRAFT_SYSTEM_PROMPT },
    ...chat,
    { role: "user", content: "Produce the issue draft JSON for this conversation now." },
  ];
}

/** Single-string prompt for the `claude -p` fallback (no structured-output support there). */
export function buildFallbackPrompt(chat: ChatMessage[]): string {
  return [
    ISSUE_DRAFT_SYSTEM_PROMPT,
    "",
    "## Conversation",
    renderTranscript(chat),
    "",
    "Respond with ONLY the JSON object (no markdown fences) matching this JSON schema:",
    JSON.stringify(ISSUE_DRAFT_JSON_SCHEMA),
  ].join("\n");
}

/** Pull the first JSON object out of model output (tolerates markdown fences / prose around it). */
export function extractJsonObject(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const candidate = fenced ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return candidate.slice(start, end + 1);
}

export type ParsedDraft = { ok: true; draft: IssueDraft } | { ok: false; error: string };

/** Parse + validate model output into an IssueDraft (never throws). */
export function parseDraft(text: string): ParsedDraft {
  const json = extractJsonObject(text);
  if (!json) return { ok: false, error: "no JSON object in output" };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = IssueDraft.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return { ok: false, error: `schema violations — ${issues}` };
  }
  return { ok: true, draft: parsed.data };
}
