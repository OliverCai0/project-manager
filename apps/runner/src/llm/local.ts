/**
 * Local model client (PM-40): drafts issues from chat with a small Ollama model on this Mac.
 *
 * Guard rails, in order:
 *   1. never load a model while a coding run is active (they already saturate memory, PM-31);
 *   2. never load when available memory < model size + headroom;
 *   3. keep_alive is short so an idle model unloads itself;
 *   4. on unavailability or two invalid outputs, fall back to `claude -p` on the owner's
 *      subscription (never a metered API key — claudeEnv strips ANTHROPIC_*).
 */
import { codingRuns } from "../activity";
import { CLAUDE_BIN, claudeEnv } from "../executors/claude-cli";
import { availableMemoryBytes } from "../resources";
import { exec } from "../workspace/exec";
import {
  buildDraftMessages,
  buildFallbackPrompt,
  type ChatMessage,
  ISSUE_DRAFT_JSON_SCHEMA,
  type IssueDraft,
  parseDraft,
} from "./issue-draft";
import { OllamaClient, type OllamaModel, OllamaUnavailableError, sameModel } from "./ollama";

const GB = 1024 ** 3;

export const DEFAULT_LOCAL_MODEL = "qwen3:4b";
/** Short so the model unloads after idle chat instead of squatting on memory. */
export const DEFAULT_KEEP_ALIVE = "2m";
/** Context buffers + KV cache + slack on top of the model's disk size. */
export const DEFAULT_HEADROOM_GB = 1.5;

export interface MemoryGuardInput {
  model: string;
  availableBytes: number;
  activeRuns: number;
  /** Models currently resident (an already-loaded model costs nothing to use). */
  loaded: OllamaModel[];
  installed: OllamaModel[];
  headroomBytes: number;
}

/** Returns a reason not to use the local model, or null. Pure — unit-testable. */
export function memoryGuardProblem(i: MemoryGuardInput): string | null {
  if (i.activeRuns > 0) {
    return `coding run active (${i.activeRuns}); not loading a local model alongside it`;
  }
  if (i.loaded.some((m) => sameModel(m.name, i.model))) return null;
  const size = i.installed.find((m) => sameModel(m.name, i.model))?.sizeBytes;
  if (size === undefined) return `model ${i.model} is not installed`;
  const neededGb = (size + i.headroomBytes) / GB;
  const availableGb = i.availableBytes / GB;
  if (availableGb < neededGb) {
    return `only ${availableGb.toFixed(1)} GB memory available; loading ${i.model} needs ~${neededGb.toFixed(1)} GB`;
  }
  return null;
}

export interface IssueDraftResult {
  draft: IssueDraft;
  source: "local" | "claude";
  /** The local model name, or "claude" when the fallback produced the draft. */
  model: string;
  /** Local generation attempts made (0 when the guard skipped the local model entirely). */
  attempts: number;
  fallbackReason?: string;
  latencyMs: number;
}

export interface LocalModelOptions {
  model?: string;
  baseUrl?: string;
  keepAlive?: string;
  headroomGb?: number;
  timeoutMs?: number;
  ollama?: OllamaClient;
  availableBytes?: () => Promise<number>;
  activeRuns?: () => number;
  /** Runs the prompt on the claude subscription and returns the raw text output. */
  claudeFallback?: (prompt: string) => Promise<string>;
}

export class LocalModelClient {
  readonly model: string;
  private readonly keepAlive: string;
  private readonly headroomBytes: number;
  private readonly timeoutMs: number;
  private readonly ollama: OllamaClient;
  private readonly availableBytes: () => Promise<number>;
  private readonly activeRuns: () => number;
  private readonly claudeFallback: (prompt: string) => Promise<string>;

  constructor(opts: LocalModelOptions = {}) {
    this.model = opts.model ?? process.env.PM_LOCAL_MODEL ?? DEFAULT_LOCAL_MODEL;
    this.keepAlive = opts.keepAlive ?? process.env.PM_LOCAL_KEEP_ALIVE ?? DEFAULT_KEEP_ALIVE;
    const headroomGb = opts.headroomGb ?? Number(process.env.PM_LOCAL_HEADROOM_GB ?? DEFAULT_HEADROOM_GB);
    this.headroomBytes = (Number.isFinite(headroomGb) ? headroomGb : DEFAULT_HEADROOM_GB) * GB;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.ollama = opts.ollama ?? new OllamaClient(opts.baseUrl);
    this.availableBytes = opts.availableBytes ?? availableMemoryBytes;
    this.activeRuns = opts.activeRuns ?? codingRuns.count;
    this.claudeFallback = opts.claudeFallback ?? runClaudeFallback;
  }

  /** Reason the local model can't be used right now, or null. */
  async guardProblem(): Promise<string | null> {
    const activeRuns = this.activeRuns();
    // Check the cheap, Ollama-independent condition first so a busy machine never even pings it.
    if (activeRuns > 0) {
      return memoryGuardProblem({
        model: this.model,
        availableBytes: 0,
        activeRuns,
        loaded: [],
        installed: [],
        headroomBytes: this.headroomBytes,
      });
    }
    const [availableBytes, loaded, installed] = await Promise.all([
      this.availableBytes(),
      this.ollama.loaded(),
      this.ollama.installed(),
    ]);
    return memoryGuardProblem({
      model: this.model,
      availableBytes,
      activeRuns,
      loaded,
      installed,
      headroomBytes: this.headroomBytes,
    });
  }

  /**
   * Draft an issue from a chat transcript. Tries the local model (twice on invalid output),
   * otherwise falls back to the claude subscription. Throws only when both paths fail.
   */
  async draftIssue(chat: ChatMessage[]): Promise<IssueDraftResult> {
    const started = Date.now();
    let guard: string | null;
    try {
      guard = await this.guardProblem();
    } catch (err) {
      if (!(err instanceof OllamaUnavailableError)) throw err;
      guard = err.message;
    }
    if (guard) return this.viaFallback(chat, guard, 0, started);

    const messages = buildDraftMessages(chat);
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      let content: string;
      try {
        const res = await this.ollama.chat({
          model: this.model,
          messages:
            attempt === 1
              ? messages
              : [
                  ...messages,
                  {
                    role: "user",
                    content: `Your previous draft was rejected (${lastError}). Return a corrected JSON object only.`,
                  },
                ],
          format: ISSUE_DRAFT_JSON_SCHEMA,
          keepAlive: this.keepAlive,
          timeoutMs: this.timeoutMs,
          options: { temperature: 0.2 },
        });
        content = res.content;
      } catch (err) {
        if (!(err instanceof OllamaUnavailableError)) throw err;
        return this.viaFallback(chat, err.message, attempt - 1, started);
      }
      const parsed = parseDraft(content);
      if (parsed.ok) {
        return {
          draft: parsed.draft,
          source: "local",
          model: this.model,
          attempts: attempt,
          latencyMs: Date.now() - started,
        };
      }
      lastError = parsed.error;
    }
    return this.viaFallback(chat, `local model produced invalid output twice: ${lastError}`, 2, started);
  }

  private async viaFallback(
    chat: ChatMessage[],
    reason: string,
    attempts: number,
    started: number,
  ): Promise<IssueDraftResult> {
    const text = await this.claudeFallback(buildFallbackPrompt(chat));
    const parsed = parseDraft(text);
    if (!parsed.ok) {
      throw new Error(`claude fallback also produced an invalid draft (${parsed.error}); local: ${reason}`);
    }
    return {
      draft: parsed.draft,
      source: "claude",
      model: "claude",
      attempts,
      fallbackReason: reason,
      latencyMs: Date.now() - started,
    };
  }
}

/** Parse `claude -p --output-format json` stdout into the result text. Pure — unit-testable. */
export function parseClaudeEnvelope(stdout: string): string {
  let envelope: { result?: unknown; is_error?: unknown; subtype?: unknown };
  try {
    envelope = JSON.parse(stdout) as typeof envelope;
  } catch {
    throw new Error(`claude fallback produced non-JSON output: ${stdout.slice(0, 300)}`);
  }
  if (envelope.is_error || typeof envelope.result !== "string") {
    throw new Error(`claude fallback errored (${String(envelope.subtype ?? "unknown")})`);
  }
  return envelope.result;
}

/** Default fallback: one-shot `claude -p` on the owner's subscription (no tools, no API key). */
async function runClaudeFallback(prompt: string): Promise<string> {
  const r = await exec(CLAUDE_BIN(), ["-p", prompt, "--output-format", "json", "--max-turns", "1"], {
    cwd: process.cwd(),
    env: claudeEnv(),
    timeoutMs: Number(process.env.PM_LOCAL_FALLBACK_TIMEOUT_MS ?? 180_000),
  });
  if (r.code !== 0) {
    throw new Error(`claude fallback exited ${r.code}: ${r.tail.slice(-300)}`);
  }
  return parseClaudeEnvelope(r.stdout);
}
