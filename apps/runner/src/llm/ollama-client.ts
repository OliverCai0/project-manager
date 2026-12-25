/**
 * Thin wrapper around the local Ollama HTTP API (PM-40): structured chat output, explicit
 * unload, and the loaded-model list used to read back resident memory. `fetchImpl` is
 * injectable so tests run against a fake server instead of a real Ollama instance.
 */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OllamaClientConfig {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export interface ChatStructuredResult {
  content: string;
  durationMs: number;
  /** Server-reported end-to-end duration (ms), when the response includes it. */
  totalDurationMs?: number;
}

export async function chatStructured(
  config: OllamaClientConfig,
  model: string,
  messages: ChatMessage[],
  schema: object,
  keepAlive: string,
): Promise<ChatStructuredResult> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const started = Date.now();
  const res = await fetchImpl(`${config.baseUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, format: schema, stream: false, keep_alive: keepAlive }),
  });
  const durationMs = Date.now() - started;
  if (!res.ok) {
    throw new Error(`ollama chat failed: ${res.status} ${(await res.text()).slice(0, 500)}`);
  }
  const body = (await res.json()) as { message?: { content?: string }; total_duration?: number };
  return {
    content: body.message?.content ?? "",
    durationMs,
    totalDurationMs: body.total_duration ? Math.round(body.total_duration / 1e6) : undefined,
  };
}

/** Evicts the model immediately: empty messages + keep_alive 0 (vs. waiting out the idle timer). */
export async function unloadModel(config: OllamaClientConfig, model: string): Promise<void> {
  const fetchImpl = config.fetchImpl ?? fetch;
  await fetchImpl(`${config.baseUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [], keep_alive: 0 }),
  });
}

export interface LoadedModel {
  name: string;
  sizeBytes: number;
  sizeVramBytes?: number;
}

/** What Ollama currently has resident — used by the eval script as a peak-memory proxy. */
export async function listLoadedModels(config: OllamaClientConfig): Promise<LoadedModel[]> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const res = await fetchImpl(`${config.baseUrl}/api/ps`);
  if (!res.ok) return [];
  const body = (await res.json()) as {
    models?: Array<{ name: string; size: number; size_vram?: number }>;
  };
  return (body.models ?? []).map((m) => ({ name: m.name, sizeBytes: m.size, sizeVramBytes: m.size_vram }));
}
