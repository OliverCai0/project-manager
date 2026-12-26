import { describe, expect, it } from "vitest";
import { type ChatMessageDto, chatStreamPath, lastMessageId, mergeMessages } from "./chat-stream";

const msg = (id: number, content = `m${id}`): ChatMessageDto => ({
  id,
  threadId: "t1",
  role: "user",
  content,
  draft: null,
  draftStatus: null,
  draftIssueRef: null,
  actions: [],
  createdBy: "user:owner",
  createdAt: "2026-12-25T00:00:00.000Z",
});

describe("mergeMessages", () => {
  it("appends new messages in order", () => {
    const merged = mergeMessages([msg(1), msg(2)], [msg(3), msg(4)]);
    expect(merged.map((m) => m.id)).toEqual([1, 2, 3, 4]);
  });

  it("dedupes redelivered messages after a reconnect", () => {
    const existing = [msg(1), msg(2)];
    const merged = mergeMessages(existing, [msg(2), msg(3)]);
    expect(merged.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it("returns the same array when nothing is new (no spurious re-renders)", () => {
    const existing = [msg(1), msg(2)];
    expect(mergeMessages(existing, [msg(1)])).toBe(existing);
    expect(mergeMessages(existing, [])).toBe(existing);
  });
});

describe("stream resume helpers", () => {
  it("resumes from the last known message id, or 0 for an empty thread", () => {
    expect(lastMessageId([])).toBe(0);
    expect(lastMessageId([msg(1), msg(9)])).toBe(9);
    expect(chatStreamPath("abc", 9)).toBe("/api/v1/chat/threads/abc/messages/stream?after=9");
  });
});
