/**
 * Minimal client for a local Ollama daemon (PM-40). Localhost only — this is the "no cloud
 * spend" path. Any transport or HTTP failure surfaces as OllamaUnavailableError so callers can
 * fall back to the claude subscription.
 */

export class OllamaUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OllamaUnavailableError";
  }
}

export interface OllamaModel {
  name: string;
  /** Disk size for installed models; resident set for loaded ones. */
  sizeBytes: number;
}

export interface OllamaChatRequest {
  model: string;
  messages: { role: string; content: string }[];
  /** JSON schema for structured outputs ("json" for free-form JSON). */
  format?: object | "json";
  /** How long the model stays resident after the call, e.g. "2m"; 0 unloads immediately. */
  keepAlive?: string | number;
  options?: Record<string, number | string | boolean>;
  timeoutMs?: number;
}

export interface OllamaChatResponse {
  model: string;
  content: string;
  totalDurationMs?: number;
  evalCount?: number;
}

/** Models may be referred to with or without a tag; Ollama defaults the tag to ":latest". */
export function sameModel(a: string, b: string): boolean {
  const norm = (s: string) => (s.includes(":") ? s : `${s}:latest`);
  return norm(a) === norm(b);
}

export class OllamaClient {
  constructor(
    readonly baseUrl: string = process.env.PM_OLLAMA_URL ?? "http://localhost:11434",
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async request(path: string, init?: RequestInit, timeoutMs = 10_000): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(new URL(path, this.baseUrl), {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new OllamaUnavailableError(
        `ollama unreachable at ${this.baseUrl} (${path}): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new OllamaUnavailableError(`ollama ${path} returned ${res.status}: ${body.slice(0, 300)}`);
    }
    return res.json();
  }

  private static toModels(data: unknown): OllamaModel[] {
    const models = (data as { models?: { name?: string; size?: number }[] })?.models ?? [];
    return models
      .filter((m) => typeof m.name === "string")
      .map((m) => ({ name: m.name as string, sizeBytes: m.size ?? 0 }));
  }

  /** Models available on disk (`ollama list`). */
  async installed(): Promise<OllamaModel[]> {
    return OllamaClient.toModels(await this.request("/api/tags"));
  }

  /** Models currently resident in memory (`ollama ps`); sizeBytes is the resident set. */
  async loaded(): Promise<OllamaModel[]> {
    return OllamaClient.toModels(await this.request("/api/ps"));
  }

  async chat(req: OllamaChatRequest): Promise<OllamaChatResponse> {
    const data = (await this.request(
      "/api/chat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: req.model,
          messages: req.messages,
          stream: false,
          ...(req.format ? { format: req.format } : {}),
          ...(req.keepAlive !== undefined ? { keep_alive: req.keepAlive } : {}),
          ...(req.options ? { options: req.options } : {}),
        }),
      },
      req.timeoutMs ?? 120_000,
    )) as {
      model?: string;
      message?: { content?: string };
      total_duration?: number;
      eval_count?: number;
    };
    return {
      model: data.model ?? req.model,
      content: data.message?.content ?? "",
      totalDurationMs: data.total_duration !== undefined ? data.total_duration / 1e6 : undefined,
      evalCount: data.eval_count,
    };
  }

  /** Evict a model from memory now (chat with empty messages and keep_alive 0). */
  async unload(model: string): Promise<void> {
    await this.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [], keep_alive: 0 }),
    });
  }

  /** Pull a model from the registry (used by the eval script, not the runner). */
  async pull(model: string, onProgress?: (status: string) => void): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchFn(new URL("/api/pull", this.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream: true }),
        signal: AbortSignal.timeout(60 * 60_000),
      });
    } catch (err) {
      throw new OllamaUnavailableError(
        `ollama unreachable at ${this.baseUrl} (/api/pull): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (!res.ok || !res.body) {
      throw new OllamaUnavailableError(`ollama pull ${model} failed: ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let lastStatus = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line) as {
            status?: string;
            error?: string;
            completed?: number;
            total?: number;
          };
          if (d.error) throw new OllamaUnavailableError(`ollama pull ${model}: ${d.error}`);
          const pct = d.total ? ` ${Math.round(((d.completed ?? 0) / d.total) * 100)}%` : "";
          const status = `${d.status ?? ""}${pct}`;
          if (status && status !== lastStatus) {
            lastStatus = status;
            onProgress?.(status);
          }
        } catch (err) {
          if (err instanceof OllamaUnavailableError) throw err;
          // ignore unparseable progress lines
        }
      }
    }
  }
}
