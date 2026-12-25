/**
 * The runner's local model client (PM-40): drafts an issue from a chat conversation using the
 * Mac's Ollama instance, guarded so it never competes with a coding run for memory, and falls
 * back to the owner's `claude -p` subscription when the local model is unavailable, blocked by
 * the guard, or produces invalid output twice.
 */
import { availableMemoryBytes } from "../resources";
import { isCodingRunActive } from "./active-run-tracker";
import {
  ISSUE_DRAFT_JSON_SCHEMA,
  ISSUE_DRAFT_SYSTEM_PROMPT,
  type IssueDraft,
  IssueDraftSchema,
} from "./issue-draft";
import { type ChatMessage, chatStructured, type OllamaClientConfig, unloadModel } from "./ollama-client";

export interface LocalModelConfig {
  baseUrl: string;
  model: string;
  /** Resident size once loaded, GB — the memory guard's threshold is this plus `headroomGb`. */
  modelSizeGb: number;
  /** Extra free memory required on top of the model itself, GB. */
  headroomGb: number;
  /** Sent on every call so Ollama unloads the model after this much idle time. */
  keepAlive: string;
  /** Invalid-JSON attempts tolerated before falling back ("twice", per PM-40). */
  maxAttempts: number;
}

export const DEFAULT_LOCAL_MODEL_CONFIG: LocalModelConfig = {
  baseUrl: "http://localhost:11434",
  model: "llama3.2:3b",
  modelSizeGb: 2.5,
  headroomGb: 2,
  keepAlive: "2m",
  maxAttempts: 2,
};

export interface LocalClientDeps {
  fetchImpl?: typeof fetch;
  /** Defaults to real OS memory via resources.ts. */
  availableMemoryGb?: () => Promise<number>;
  /** Defaults to the shared active-coding-run counter. */
  isCodingRunActive?: () => boolean;
  fallback: (conversation: ChatMessage[]) => Promise<IssueDraft>;
}

export type DraftSource = "local" | "fallback";

export interface DraftIssueResult {
  draft: IssueDraft;
  source: DraftSource;
  model?: string;
  latencyMs?: number;
  /** Present when source is "fallback": why the local model wasn't used. */
  reason?: string;
}

const GB = 1024 ** 3;

/** Returns a reason the local model must not be loaded right now, or null. */
export async function memoryGuardProblem(
  config: LocalModelConfig,
  deps: Pick<LocalClientDeps, "availableMemoryGb" | "isCodingRunActive"> = {},
): Promise<string | null> {
  const activeCheck = deps.isCodingRunActive ?? isCodingRunActive;
  if (activeCheck()) return "a coding run is active";
  const measure = deps.availableMemoryGb ?? (async () => (await availableMemoryBytes()) / GB);
  const available = await measure();
  const threshold = config.modelSizeGb + config.headroomGb;
  if (available < threshold) {
    return `only ${available.toFixed(1)} GB available (< ${threshold.toFixed(1)} GB needed for ${config.model})`;
  }
  return null;
}

export async function draftIssueLocally(
  conversation: ChatMessage[],
  config: LocalModelConfig,
  deps: LocalClientDeps,
): Promise<DraftIssueResult> {
  const guardReason = await memoryGuardProblem(config, deps);
  if (guardReason) {
    return { draft: await deps.fallback(conversation), source: "fallback", reason: guardReason };
  }

  const ollamaConfig: OllamaClientConfig = { baseUrl: config.baseUrl, fetchImpl: deps.fetchImpl };
  let lastError = "";
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    let content: string;
    let latencyMs: number;
    try {
      const result = await chatStructured(
        ollamaConfig,
        config.model,
        [{ role: "system", content: ISSUE_DRAFT_SYSTEM_PROMPT }, ...conversation],
        ISSUE_DRAFT_JSON_SCHEMA,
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
    const parsed = IssueDraftSchema.safeParse(parsedJson);
    if (parsed.success) {
      await unloadModel(ollamaConfig, config.model).catch(() => {});
      return { draft: parsed.data, source: "local", model: config.model, latencyMs };
    }
    lastError = `local model output failed schema validation: ${parsed.error.issues.map((i) => i.message).join("; ")}`;
  }

  await unloadModel(ollamaConfig, config.model).catch(() => {});
  return { draft: await deps.fallback(conversation), source: "fallback", reason: lastError };
}
