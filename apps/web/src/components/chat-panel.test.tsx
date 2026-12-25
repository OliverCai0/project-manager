import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatMessageDto, ChatThreadDto } from "@/lib/chat-stream";
import { ChatPanel } from "./chat-panel";

const thread = (over: Partial<ChatThreadDto> = {}): ChatThreadDto => ({
  id: "11111111-2222-4333-8444-555555555555",
  appKey: "PM",
  title: "Dark mode",
  status: "idle",
  createdBy: "user:owner",
  createdAt: "2026-12-25T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
  ...over,
});

const userMessage = (id: number, content: string): ChatMessageDto => ({
  id,
  threadId: thread().id,
  role: "user",
  content,
  draft: null,
  draftStatus: null,
  draftIssueRef: null,
  createdBy: "user:owner",
  createdAt: "2026-12-25T00:00:01.000Z",
});

const draft = {
  title: "Add dark mode toggle",
  description: "Let the owner switch themes from the nav bar.",
  acceptanceCriteria: ["A toggle in the nav switches the theme", "The choice persists across reloads"],
  priority: 3,
  riskLevel: "low" as const,
  labels: ["ui"],
  dependencies: ["PM-12"],
};

const draftMessage = (over: Partial<ChatMessageDto> = {}): ChatMessageDto => ({
  id: 2,
  threadId: thread().id,
  role: "assistant",
  content: "Here's a draft.",
  draft,
  draftStatus: "proposed",
  draftIssueRef: null,
  createdBy: "agent:worker",
  createdAt: "2026-12-25T00:00:02.000Z",
  ...over,
});

const noop = async () => ({});

describe("ChatPanel", () => {
  it("shows a banner when no runner is online", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[userMessage(1, "hi")]}
        anyRunnerOnline={false}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
      />,
    );
    expect(html).toContain("No runner is online right now");
  });

  it("hides the banner when a runner is online", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[userMessage(1, "hi")]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
      />,
    );
    expect(html).not.toContain("No runner is online right now");
  });

  it("renders a proposed draft with acceptance criteria, dependencies and a Create button", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[userMessage(1, "I want dark mode"), draftMessage()]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
      />,
    );
    expect(html).toContain("Add dark mode toggle");
    expect(html).toContain("A toggle in the nav switches the theme");
    expect(html).toContain("PM-12");
    expect(html).toContain("Create in PM");
  });

  it("shows the created issue link instead of Create once confirmed", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[draftMessage({ draftStatus: "created", draftIssueRef: "PM-99" })]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
      />,
    );
    expect(html).toContain("PM-99");
    expect(html).not.toContain("Create in PM");
  });

  it("shows a thinking indicator while the thread is awaiting a reply", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread({ status: "awaiting_reply" })}
        initialMessages={[userMessage(1, "hi")]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
      />,
    );
    expect(html).toContain("assistant is thinking");
  });
});
