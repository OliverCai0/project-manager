import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CreateIssueInput } from "@pm/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codingRuns } from "../activity";
import {
  buildFallbackPrompt,
  draftToCreateIssueInput,
  extractJsonObject,
  ISSUE_DRAFT_JSON_SCHEMA,
  IssueDraft,
  parseDraft,
} from "./issue-draft";
import { LocalModelClient, memoryGuardProblem, parseClaudeEnvelope } from "./local";
import { OllamaClient, OllamaUnavailableError, sameModel } from "./ollama";

const GB = 1024 ** 3;

const VALID_DRAFT = {
  title: "Add dark mode toggle",
  description: "Users want a dark theme for night use; toggle in the header, persisted.",
  acceptanceCriteria: ["Toggle persists across reloads", "Defaults to prefers-color-scheme"],
  priority: 3,
  riskLevel: "low",
  labels: ["ui"],
  dependencies: [],
};

const CHAT = [
  { role: "user" as const, content: "The UI is blinding at night, add a dark mode toggle." },
  { role: "assistant" as const, content: "Will do: header toggle, persisted, system default." },
];

/** In-process fake Ollama daemon: /api/tags, /api/ps, /api/chat with scripted responses. */
class FakeOllama {
  server: Server;
  url = "";
  installed: { name: string; size: number }[] = [{ name: "qwen3:4b", size: 2.5 * GB }];
  loaded: { name: string; size: number }[] = [];
  /** Shifted per /api/chat call; last one repeats. */
  chatContents: string[] = [JSON.stringify(VALID_DRAFT)];
  chatRequests: Record<string, unknown>[] = [];
  unloads: string[] = [];
  /** When set, every request fails with this HTTP status. */
  failWith: number | null = null;

  constructor() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        if (this.failWith) {
          res.writeHead(this.failWith);
          return res.end("boom");
        }
        const json = (data: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (req.url === "/api/tags") return json({ models: this.installed });
        if (req.url === "/api/ps") return json({ models: this.loaded });
        if (req.url === "/api/chat") {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          if (Array.isArray(parsed.messages) && parsed.messages.length === 0) {
            this.unloads.push(String(parsed.model));
            return json({ model: parsed.model, done: true });
          }
          this.chatRequests.push(parsed);
          const content = this.chatContents.length > 1 ? this.chatContents.shift() : this.chatContents[0];
          return json({
            model: parsed.model,
            message: { role: "assistant", content: content ?? "" },
            done: true,
            total_duration: 42e6,
            eval_count: 7,
          });
        }
        res.writeHead(404);
        res.end();
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }
}

let fake: FakeOllama;
beforeEach(async () => {
  fake = new FakeOllama();
  await fake.start();
});
afterEach(async () => {
  await fake.stop();
});

/** A client with plenty of memory, no active runs, and a fallback that records its use. */
function client(overrides: ConstructorParameters<typeof LocalModelClient>[0] = {}) {
  const fallbackPrompts: string[] = [];
  const c = new LocalModelClient({
    model: "qwen3:4b",
    baseUrl: fake.url,
    availableBytes: async () => 8 * GB,
    activeRuns: () => 0,
    claudeFallback: async (prompt) => {
      fallbackPrompts.push(prompt);
      return `Here is the draft:\n\`\`\`json\n${JSON.stringify(VALID_DRAFT)}\n\`\`\``;
    },
    ...overrides,
  });
  return { c, fallbackPrompts };
}

describe("draft schema and parsing", () => {
  it("a valid draft maps onto CreateIssueInput", () => {
    const draft = IssueDraft.parse(VALID_DRAFT);
    const input = draftToCreateIssueInput(draft);
    expect(CreateIssueInput.safeParse(input).success).toBe(true);
    expect(input.acceptanceCriteria).toBe(
      "- Toggle persists across reloads\n- Defaults to prefers-color-scheme",
    );
    expect(input.priority).toBe(3);
  });

  it("extracts JSON from fenced or prose-wrapped output and reports schema violations", () => {
    expect(extractJsonObject('text ```json\n{"a":1}\n``` more')).toBe('{"a":1}');
    expect(extractJsonObject("no json here")).toBeNull();
    expect(parseDraft("garbage")).toMatchObject({ ok: false, error: expect.stringContaining("no JSON") });
    const bad = parseDraft(JSON.stringify({ ...VALID_DRAFT, priority: 9 }));
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("priority") });
  });

  it("the JSON schema sent to Ollama covers every draft field", () => {
    const props = (ISSUE_DRAFT_JSON_SCHEMA as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(props).sort()).toEqual([
      "acceptanceCriteria",
      "dependencies",
      "description",
      "labels",
      "priority",
      "riskLevel",
      "title",
    ]);
  });
});

describe("memory guard", () => {
  const base = {
    model: "qwen3:4b",
    availableBytes: 8 * GB,
    activeRuns: 0,
    loaded: [],
    installed: [{ name: "qwen3:4b", sizeBytes: 2.5 * GB }],
    headroomBytes: 1.5 * GB,
  };

  it("allows when memory is ample and nothing is running", () => {
    expect(memoryGuardProblem(base)).toBeNull();
  });

  it("refuses below model size + headroom", () => {
    expect(memoryGuardProblem({ ...base, availableBytes: 3.5 * GB })).toContain("needs ~4.0 GB");
  });

  it("refuses while a coding run is active", () => {
    expect(memoryGuardProblem({ ...base, activeRuns: 1 })).toContain("coding run active");
  });

  it("allows an already-loaded model even when memory is low", () => {
    expect(
      memoryGuardProblem({
        ...base,
        availableBytes: 1 * GB,
        loaded: [{ name: "qwen3:4b", sizeBytes: 3 * GB }],
      }),
    ).toBeNull();
  });

  it("refuses an uninstalled model and matches names tag-insensitively", () => {
    expect(memoryGuardProblem({ ...base, model: "nope:1b" })).toContain("not installed");
    expect(sameModel("llama3.2", "llama3.2:latest")).toBe(true);
    expect(sameModel("llama3.2:3b", "llama3.2:1b")).toBe(false);
  });
});

describe("LocalModelClient.draftIssue", () => {
  it("uses Ollama structured outputs with the draft schema and a short keep_alive", async () => {
    const { c, fallbackPrompts } = client();
    const result = await c.draftIssue(CHAT);
    expect(result).toMatchObject({ source: "local", model: "qwen3:4b", attempts: 1 });
    expect(result.draft.title).toBe(VALID_DRAFT.title);
    expect(CreateIssueInput.safeParse(draftToCreateIssueInput(result.draft)).success).toBe(true);
    expect(fallbackPrompts).toHaveLength(0);

    const req = fake.chatRequests[0] as { format?: { properties?: object }; keep_alive?: string };
    expect(Object.keys(req.format?.properties ?? {})).toContain("acceptanceCriteria");
    expect(req.keep_alive).toBe("2m"); // short: the model unloads itself after idle
    const messages = (fake.chatRequests[0] as { messages: { role: string; content: string }[] }).messages;
    expect(messages[0]?.role).toBe("system");
    expect(messages.map((m) => m.content).join("\n")).toContain("blinding at night");
  });

  it("retries once on invalid output, telling the model what was wrong", async () => {
    fake.chatContents = ["not json at all", JSON.stringify(VALID_DRAFT)];
    const { c } = client();
    const result = await c.draftIssue(CHAT);
    expect(result).toMatchObject({ source: "local", attempts: 2 });
    const retry = fake.chatRequests[1] as { messages: { content: string }[] };
    expect(retry.messages.at(-1)?.content).toContain("rejected");
  });

  it("falls back to the claude subscription after two invalid outputs", async () => {
    fake.chatContents = [JSON.stringify({ title: "missing everything" })];
    const { c, fallbackPrompts } = client();
    const result = await c.draftIssue(CHAT);
    expect(result).toMatchObject({ source: "claude", model: "claude", attempts: 2 });
    expect(result.fallbackReason).toContain("invalid output twice");
    expect(result.draft.title).toBe(VALID_DRAFT.title);
    expect(fake.chatRequests).toHaveLength(2);
    // the fallback prompt carries the conversation and the schema
    expect(fallbackPrompts[0]).toContain("blinding at night");
    expect(fallbackPrompts[0]).toContain("acceptanceCriteria");
  });

  it("falls back when Ollama is unreachable", async () => {
    const { c, fallbackPrompts } = client({ baseUrl: "http://127.0.0.1:9" });
    const result = await c.draftIssue(CHAT);
    expect(result.source).toBe("claude");
    expect(result.fallbackReason).toContain("unreachable");
    expect(fallbackPrompts).toHaveLength(1);
  });

  it("refuses to load below the memory threshold and falls back instead", async () => {
    const { c } = client({ availableBytes: async () => 3 * GB });
    const result = await c.draftIssue(CHAT);
    expect(result.source).toBe("claude");
    expect(result.fallbackReason).toContain("GB memory available");
    expect(fake.chatRequests).toHaveLength(0); // the model was never asked to load
  });

  it("refuses while a coding run is active (via the shared counter by default)", async () => {
    const endRun = codingRuns.begin();
    try {
      const { c } = client({ activeRuns: undefined });
      const result = await c.draftIssue(CHAT);
      expect(result.source).toBe("claude");
      expect(result.fallbackReason).toContain("coding run active");
      expect(fake.chatRequests).toHaveLength(0);
    } finally {
      endRun();
    }
    expect(codingRuns.count()).toBe(0);
  });

  it("uses a loaded model even when available memory is low", async () => {
    fake.loaded = [{ name: "qwen3:4b", size: 3 * GB }];
    const { c } = client({ availableBytes: async () => 1 * GB });
    const result = await c.draftIssue(CHAT);
    expect(result.source).toBe("local");
  });

  it("throws only when the fallback output is also invalid", async () => {
    fake.chatContents = ["junk"];
    const { c } = client({ claudeFallback: async () => "also junk" });
    await expect(c.draftIssue(CHAT)).rejects.toThrow(/claude fallback also produced an invalid draft/);
  });
});

describe("ollama client plumbing", () => {
  it("unload() evicts via empty messages + keep_alive 0", async () => {
    const ollama = new OllamaClient(fake.url);
    await ollama.unload("qwen3:4b");
    expect(fake.unloads).toEqual(["qwen3:4b"]);
  });

  it("HTTP errors surface as OllamaUnavailableError", async () => {
    fake.failWith = 500;
    const ollama = new OllamaClient(fake.url);
    await expect(ollama.installed()).rejects.toThrow(OllamaUnavailableError);
  });

  it("parseClaudeEnvelope extracts the result text and rejects errors", () => {
    expect(parseClaudeEnvelope(JSON.stringify({ result: "{}", is_error: false }))).toBe("{}");
    expect(() => parseClaudeEnvelope(JSON.stringify({ is_error: true, subtype: "error" }))).toThrow(
      /errored/,
    );
    expect(() => parseClaudeEnvelope("not json")).toThrow(/non-JSON/);
  });

  it("fallback prompt is self-contained", () => {
    const p = buildFallbackPrompt(CHAT);
    expect(p).toContain("User: The UI is blinding at night");
    expect(p).toContain('"acceptanceCriteria"');
  });
});
