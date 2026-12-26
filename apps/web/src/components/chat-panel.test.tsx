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
  actions: [],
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
  actions: [],
  createdBy: "agent:worker",
  createdAt: "2026-12-25T00:00:02.000Z",
  ...over,
});

const proposedAction = (over: Record<string, unknown> = {}) => ({
  id: "aaaaaaaa-2222-4333-8444-555555555555",
  threadId: thread().id,
  messageId: 3,
  action: { kind: "update_issue" as const, ref: "PM-7", fields: { priority: 1 } },
  status: "proposed" as const,
  resultRef: null,
  resultSummary: null,
  executedBy: null,
  executedAt: null,
  createdBy: "agent:chat",
  createdAt: "2026-12-25T00:00:03.000Z",
  updatedAt: "2026-12-25T00:00:03.000Z",
  ...over,
});

const actionMessage = (over: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 3,
  threadId: thread().id,
  role: "assistant",
  content: "PM-7 is low priority right now. Want me to bump it?",
  draft: null,
  draftStatus: null,
  draftIssueRef: null,
  actions: [proposedAction()],
  createdBy: "agent:chat",
  createdAt: "2026-12-25T00:00:03.000Z",
  ...over,
});

const noop = async () => ({});
const actionProps = { confirmChatAction: noop, rejectChatAction: noop };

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
        {...actionProps}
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
        {...actionProps}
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
        {...actionProps}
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
        {...actionProps}
      />,
    );
    expect(html).toContain("PM-99");
    expect(html).not.toContain("Create in PM");
  });

  it("renders a proposed action (PM-56) with Confirm/Reject, nothing executed yet", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[actionMessage()]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
        {...actionProps}
      />,
    );
    expect(html).toContain("Update PM-7");
    expect(html).toContain("Confirm");
    expect(html).toContain("Reject");
    expect(html).not.toContain("Done");
    expect(html).not.toContain("Rejected");
  });

  it("shows the result instead of Confirm/Reject once an action is executed", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[
          actionMessage({
            actions: [
              proposedAction({ status: "executed", resultRef: "PM-7", resultSummary: "Updated PM-7" }),
            ],
          }),
        ]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
        {...actionProps}
      />,
    );
    expect(html).toContain("Done");
    expect(html).toContain("PM-7");
    expect(html).not.toContain(">Confirm<");
  });

  it("shows Rejected once an action is rejected, with no further buttons", () => {
    const html = renderToStaticMarkup(
      <ChatPanel
        appKey="PM"
        initialThread={thread()}
        initialMessages={[actionMessage({ actions: [proposedAction({ status: "rejected" })] })]}
        anyRunnerOnline={true}
        postMessage={noop}
        createIssueFromDraft={async () => ({})}
        {...actionProps}
      />,
    );
    expect(html).toContain("Rejected");
    expect(html).not.toContain(">Confirm<");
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
        {...actionProps}
      />,
    );
    expect(html).toContain("assistant is thinking");
  });
});
