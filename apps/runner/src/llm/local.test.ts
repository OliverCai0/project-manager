import { afterEach, describe, expect, it, vi } from "vitest";
import { beginCodingRun, resetActiveCodingRunsForTests } from "./active-run-tracker";
import { createFakeOllama } from "./fake-ollama";
import type { IssueDraft } from "./issue-draft";
import { DEFAULT_LOCAL_MODEL_CONFIG, draftIssueLocally, memoryGuardProblem } from "./local";

const VALID_DRAFT: IssueDraft = {
  title: "Fix flaky CI retry",
  description: "Retry the DB connection setup with backoff.",
  acceptanceCriteria: ["Connection retries with backoff", "Retries are logged"],
  priority: 3,
  riskLevel: "low",
  labels: [],
  dependencies: [],
};

const CONFIG = { ...DEFAULT_LOCAL_MODEL_CONFIG, modelSizeGb: 2, headroomGb: 2 };
const CONVERSATION = [{ role: "user" as const, content: "Our CI retries are flaky" }];

function fallbackSpy(draft: IssueDraft = VALID_DRAFT) {
  return vi.fn(async () => draft);
}

describe("memoryGuardProblem", () => {
  afterEach(() => resetActiveCodingRunsForTests());

  it("refuses when available memory is below model size + headroom", async () => {
    const problem = await memoryGuardProblem(CONFIG, { availableMemoryGb: async () => 3 });
    expect(problem).toContain("only 3.0 GB available");
    expect(problem).toContain("< 4.0 GB needed");
  });

  it("allows when available memory is at/above the threshold", async () => {
    const problem = await memoryGuardProblem(CONFIG, { availableMemoryGb: async () => 4 });
    expect(problem).toBeNull();
  });

  it("refuses while a coding run is active, even with plenty of memory", async () => {
    const release = beginCodingRun();
    const problem = await memoryGuardProblem(CONFIG, { availableMemoryGb: async () => 100 });
    expect(problem).toContain("coding run is active");
    release();
  });

  it("checks the shared active-run counter by default when no override is given", async () => {
    const release = beginCodingRun();
    const problem = await memoryGuardProblem(CONFIG, { availableMemoryGb: async () => 100 });
    expect(problem).toContain("coding run is active");
    release();
    expect(await memoryGuardProblem(CONFIG, { availableMemoryGb: async () => 100 })).toBeNull();
  });
});

describe("draftIssueLocally", () => {
  afterEach(() => resetActiveCodingRunsForTests());

  it("uses Ollama structured outputs with the draft schema and a short keep_alive", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(VALID_DRAFT) });
    const fallback = fallbackSpy();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result).toMatchObject({ source: "local", draft: VALID_DRAFT, model: CONFIG.model });
    expect(fallback).not.toHaveBeenCalled();
    const chatBody = fake.calls.find((c) => c.url.endsWith("/api/chat") && c.body.messages?.length > 0)?.body;
    expect(chatBody).toMatchObject({ model: CONFIG.model, keep_alive: CONFIG.keepAlive, stream: false });
    expect(chatBody.format).toMatchObject({ type: "object" });
    // unloaded right after a successful draft so it doesn't linger before a coding run starts
    expect(fake.unloadCalls()).toHaveLength(1);
  });

  it("refuses to load below the memory threshold and falls back instead (zero chat requests)", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(VALID_DRAFT) });
    const fallback = fallbackSpy();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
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

  it("refuses while a coding run is active (via the shared counter by default)", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify(VALID_DRAFT) });
    const fallback = fallbackSpy();
    const release = beginCodingRun();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      fallback,
    });
    release();
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("coding run is active");
    expect(fake.chatCallCount()).toBe(0);
  });

  it("falls back after two invalid-JSON responses from the local model", async () => {
    const fake = createFakeOllama({ chat: () => "not json" });
    const fallback = fallbackSpy();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("invalid JSON");
    expect(fake.chatCallCount()).toBe(CONFIG.maxAttempts);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fake.unloadCalls()).toHaveLength(1);
  });

  it("falls back after two schema-invalid responses from the local model", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify({ title: "only a title" }) });
    const fallback = fallbackSpy();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("schema validation");
    expect(fake.chatCallCount()).toBe(CONFIG.maxAttempts);
  });

  it("falls back immediately (no retries) when Ollama is unreachable", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const fallback = fallbackSpy();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
      fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("fallback");
    expect(result.reason).toContain("unavailable");
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("recovers on the second attempt after one invalid response", async () => {
    const fake = createFakeOllama({
      chat: (_body, idx) => (idx === 0 ? "not json" : JSON.stringify(VALID_DRAFT)),
    });
    const fallback = fallbackSpy();
    const result = await draftIssueLocally(CONVERSATION, CONFIG, {
      fetchImpl: fake.fetchImpl,
      availableMemoryGb: async () => 10,
      isCodingRunActive: () => false,
      fallback,
    });
    expect(result.source).toBe("local");
    expect(fake.chatCallCount()).toBe(2);
    expect(fallback).not.toHaveBeenCalled();
  });
});
