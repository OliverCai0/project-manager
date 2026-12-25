import { afterEach, describe, expect, it, vi } from "vitest";
import { resetActiveCodingRunsForTests } from "./active-run-tracker";
import { type ChatReply, draftChatReply } from "./chat-reply";
import { createFakeOllama } from "./fake-ollama";
import { DEFAULT_LOCAL_MODEL_CONFIG } from "./local";

const VALID_DRAFT = {
  title: "Add dark mode",
  description: "Let the owner switch themes.",
  acceptanceCriteria: ["A toggle switches the theme", "The choice persists"],
  priority: 3,
  riskLevel: "low" as const,
  labels: [],
  dependencies: [],
};

const CLARIFYING_REPLY: ChatReply = { message: "What should the toggle look like?", draft: null };
const DRAFT_REPLY: ChatReply = { message: "Here's a draft.", draft: VALID_DRAFT };

const CONFIG = { ...DEFAULT_LOCAL_MODEL_CONFIG, modelSizeGb: 2, headroomGb: 2 };
const CONTEXT = { appKey: "PM", northStar: null, openIssues: [] };
const CONVERSATION = [{ role: "user" as const, content: "I want dark mode" }];

function fallbackSpy(reply: ChatReply = DRAFT_REPLY) {
  return vi.fn(async () => reply);
}

describe("draftChatReply", () => {
  afterEach(() => resetActiveCodingRunsForTests());

  it("uses the local model and can return a clarifying question with no draft", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(CLARIFYING_REPLY) });
    const fallback = fallbackSpy();
    const result = await draftChatReply(CONVERSATION, CONTEXT, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result).toMatchObject({ source: "local", reply: CLARIFYING_REPLY, model: CONFIG.model });
    expect(fallback).not.toHaveBeenCalled();
    expect(fake.unloadCalls()).toHaveLength(1);
  });

  it("returns a draft once the model has enough to propose one", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(DRAFT_REPLY) });
    const result = await draftChatReply(CONVERSATION, CONTEXT, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback: fallbackSpy(),
    });
    expect(result.source).toBe("local");
    expect(result.reply.draft).toMatchObject({ title: "Add dark mode" });
  });

  it("includes the app's open issues and north star in the system prompt", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(CLARIFYING_REPLY) });
    await draftChatReply(
      CONVERSATION,
      { appKey: "PM", northStar: "Build a factory.", openIssues: [{ ref: "PM-12", title: "Add docs" }] },
      CONFIG,
      {
        fetchImpl: fake.fetchImpl,
        availableMemoryGb: async () => 10,
        isCodingRunActive: () => false,
        fallback: fallbackSpy(),
      },
    );
    const system = fake.calls.find((c) => c.url.endsWith("/api/chat"))?.body.messages?.[0]?.content as string;
    expect(system).toContain("Build a factory.");
    expect(system).toContain("PM-12: Add docs");
  });

  it("falls back below the memory threshold without calling Ollama", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(DRAFT_REPLY) });
    const fallback = fallbackSpy();
    const result = await draftChatReply(CONVERSATION, CONTEXT, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 1,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("only 1.0 GB available");
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fake.chatCallCount()).toBe(0);
  });

  it("falls back after two invalid-JSON responses from the local model", async () => {
    const fake = createFakeOllama({ chat: () => "not json" });
    const fallback = fallbackSpy();
    const result = await draftChatReply(CONVERSATION, CONTEXT, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("invalid JSON");
    expect(fake.chatCallCount()).toBe(CONFIG.maxAttempts);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("falls back immediately when Ollama is unreachable", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const fallback = fallbackSpy();
    const result = await draftChatReply(CONVERSATION, CONTEXT, CONFIG, {
      fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("unavailable");
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});
