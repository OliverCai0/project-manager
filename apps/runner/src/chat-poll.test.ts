import { describe, expect, it } from "vitest";
import { runChatPollLoop } from "./chat-poll";
import type { ChatContext, ChatReplyResult } from "./llm/chat-reply";
import type { ChatMessage } from "./llm/ollama-client";
import type { Logger, RunnerApi } from "./types";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const CONFIG = { baseUrl: "", model: "m", modelSizeGb: 1, headroomGb: 1, keepAlive: "0", maxAttempts: 1 };

function fakeApi(over: Partial<RunnerApi> = {}): RunnerApi {
  return {
    listDocuments: async () => [],
    listIssues: async () => [],
    claimChatThread: async () => ({ thread: null, messages: [], chatActive: false }),
    postChatMessage: async () => ({
      id: 1,
      threadId: "t",
      role: "assistant",
      content: "",
      draft: null,
      draftStatus: null,
      draftIssueRef: null,
      actions: [],
      createdBy: "agent:worker",
      createdAt: new Date().toISOString(),
    }),
    // biome-ignore lint/suspicious/noExplicitAny: not exercised by these tests
    ...(over as any),
  } as RunnerApi;
}

describe("runChatPollLoop", () => {
  it("does nothing when no thread is awaiting a reply", async () => {
    const controller = new AbortController();
    const api = fakeApi();
    await runChatPollLoop({
      api,
      runnerName: "mac",
      appKeys: ["PM"],
      modelConfig: CONFIG,
      log: quiet,
      signal: controller.signal,
      maxIterations: 2,
      activeIntervalMs: 1,
      idleIntervalMs: 1,
    });
    // no throw, no crash — nothing else to assert without spying on claimChatThread
  });

  it("claims a thread, answers it, and posts the reply back", async () => {
    const controller = new AbortController();
    const posted: unknown[] = [];
    let claims = 0;
    const api = fakeApi({
      claimChatThread: async () => {
        claims++;
        if (claims > 1) return { thread: null, messages: [], chatActive: false };
        return {
          thread: {
            id: "thread-1",
            appId: "app-1",
            appKey: "PM",
            title: null,
            status: "awaiting_reply",
            uiActiveAt: null,
            answeringUntil: new Date().toISOString(),
            createdBy: "user:owner",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          messages: [
            {
              id: 1,
              threadId: "thread-1",
              role: "user",
              content: "I want dark mode",
              draft: null,
              draftStatus: null,
              draftIssueRef: null,
              actions: [],
              createdBy: "user:owner",
              createdAt: new Date().toISOString(),
            },
          ],
          chatActive: true,
        };
      },
      postChatMessage: async (_threadId: string, input: unknown) => {
        posted.push(input);
        return {
          id: 2,
          threadId: "thread-1",
          role: "assistant",
          content: "",
          draft: null,
          draftStatus: null,
          draftIssueRef: null,
          actions: [],
          createdBy: "agent:worker",
          createdAt: new Date().toISOString(),
        };
      },
    });

    const answer = async (conversation: ChatMessage[], context: ChatContext): Promise<ChatReplyResult> => {
      expect(conversation).toEqual([{ role: "user", content: "I want dark mode" }]);
      expect(context.appKey).toBe("PM");
      return { reply: { message: "What should it look like?", draft: null }, source: "local", model: "m" };
    };

    await runChatPollLoop({
      api,
      runnerName: "mac",
      appKeys: ["PM"],
      modelConfig: CONFIG,
      log: quiet,
      signal: controller.signal,
      maxIterations: 2,
      activeIntervalMs: 1,
      idleIntervalMs: 1,
      answer,
    });

    expect(posted).toEqual([{ role: "assistant", content: "What should it look like?", draft: undefined }]);
  });

  it("keeps running when claiming fails, and recovers on the next iteration", async () => {
    const controller = new AbortController();
    let calls = 0;
    const api = fakeApi({
      claimChatThread: async () => {
        calls++;
        if (calls === 1) throw new Error("API unavailable");
        return { thread: null, messages: [], chatActive: false };
      },
    });
    await runChatPollLoop({
      api,
      runnerName: "mac",
      appKeys: ["PM"],
      modelConfig: CONFIG,
      log: quiet,
      signal: controller.signal,
      maxIterations: 2,
      activeIntervalMs: 1,
      idleIntervalMs: 1,
    });
    expect(calls).toBe(2);
  });
});
