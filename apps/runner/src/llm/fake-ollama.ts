/**
 * A fake Ollama HTTP server for tests (PM-40): implements just enough of `/api/chat` and
 * `/api/ps` to drive the local client and eval script without a real Ollama instance.
 */
export interface FakeOllamaCall {
  url: string;
  // biome-ignore lint/suspicious/noExplicitAny: request bodies vary per endpoint
  body: any;
}

export interface FakeOllamaOptions {
  /** Called once per non-unload /api/chat request; return assistant content or throw. */
  // biome-ignore lint/suspicious/noExplicitAny: Ollama's request body
  chat: (body: any, callIndex: number) => string | Promise<string>;
  /** Models currently loaded, as reported by /api/ps. */
  loaded?: { name: string; sizeBytes: number }[];
}

export interface FakeOllama {
  fetchImpl: typeof fetch;
  calls: FakeOllamaCall[];
  chatCallCount: () => number;
  unloadCalls: () => FakeOllamaCall[];
}

function isUnloadCall(body: { messages?: unknown[]; keep_alive?: unknown }): boolean {
  return Array.isArray(body.messages) && body.messages.length === 0 && body.keep_alive === 0;
}

export function createFakeOllama(opts: FakeOllamaOptions): FakeOllama {
  const calls: FakeOllamaCall[] = [];
  let chatCallCount = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const urlStr = String(url);
    // biome-ignore lint/suspicious/noExplicitAny: request bodies vary per endpoint
    const body: any = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: urlStr, body });
    if (urlStr.endsWith("/api/chat")) {
      if (isUnloadCall(body)) {
        return new Response(JSON.stringify({ message: { content: "" } }), { status: 200 });
      }
      const idx = chatCallCount++;
      const content = await opts.chat(body, idx);
      return new Response(JSON.stringify({ message: { content }, total_duration: 1_000_000 }), {
        status: 200,
      });
    }
    if (urlStr.endsWith("/api/ps")) {
      return new Response(
        JSON.stringify({ models: (opts.loaded ?? []).map((m) => ({ ...m, size: m.sizeBytes })) }),
        {
          status: 200,
        },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    calls,
    chatCallCount: () => chatCallCount,
    unloadCalls: () => calls.filter((c) => c.url.endsWith("/api/chat") && isUnloadCall(c.body)),
  };
}
