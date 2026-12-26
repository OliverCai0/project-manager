"use client";

import type { IssueDraft } from "@pm/shared";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  type ChatActionDto,
  type ChatMessageDto,
  type ChatThreadDto,
  chatStreamPath,
  lastMessageId,
  mergeMessages,
} from "@/lib/chat-stream";
import { PRIORITY_LABEL, parseActor, RISK_STYLE } from "@/lib/ui";

type Connection = "connecting" | "live" | "reconnecting";

/** The UI re-marks the thread active well inside the server's activity window (PM-42). */
const ACTIVE_PING_MS = 5000;

export function ChatPanel({
  appKey,
  initialThread,
  initialMessages,
  anyRunnerOnline,
  postMessage,
  createIssueFromDraft,
  confirmChatAction,
  rejectChatAction,
}: {
  appKey: string;
  initialThread: ChatThreadDto;
  initialMessages: ChatMessageDto[];
  anyRunnerOnline: boolean;
  postMessage: (threadId: string, content: string) => Promise<{ error?: string }>;
  createIssueFromDraft: (
    threadId: string,
    messageId: number,
  ) => Promise<{ error?: string; issueRef?: string }>;
  /** PM-56: nothing changes until this is called; the server executes it exactly once. */
  confirmChatAction: (
    actionId: string,
  ) => Promise<{ error?: string; resultRef?: string | null; resultSummary?: string | null }>;
  /** PM-56: leaves all data unchanged. */
  rejectChatAction: (actionId: string) => Promise<{ error?: string }>;
}) {
  const [thread, setThread] = useState(initialThread);
  const [messages, setMessages] = useState(initialMessages);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const source = new EventSource(chatStreamPath(thread.id, lastMessageId(initialMessages)));
    source.addEventListener("chat_message", (e) => {
      setMessages((prev) => mergeMessages(prev, [JSON.parse(e.data) as ChatMessageDto]));
    });
    source.addEventListener("thread", (e) => setThread(JSON.parse(e.data) as ChatThreadDto));
    source.onopen = () => setConnection("live");
    source.onerror = () => setConnection((c) => (c === "connecting" ? c : "reconnecting"));
    return () => source.close();
  }, [thread.id, initialMessages]);

  // Mark the thread active while this panel is mounted: the runner polls fast only then.
  useEffect(() => {
    const mark = (active: boolean) =>
      fetch(`/api/v1/chat/threads/${thread.id}/active`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ active }),
        keepalive: !active,
      }).catch(() => {});
    mark(true);
    const timer = setInterval(() => mark(true), ACTIVE_PING_MS);
    return () => {
      clearInterval(timer);
      mark(false);
    };
  }, [thread.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, []);

  async function send() {
    const content = input.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    const result = await postMessage(thread.id, content);
    setSending(false);
    if (result.error) setError(result.error);
    else setInput("");
  }

  function handleDraftCreated(messageId: number, issueRef: string) {
    setMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, draftStatus: "created", draftIssueRef: issueRef } : m)),
    );
  }

  function handleActionSettled(messageId: number, actionId: string, patch: Partial<ChatActionDto>) {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId
          ? { ...m, actions: m.actions.map((a) => (a.id === actionId ? { ...a, ...patch } : a)) }
          : m,
      ),
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col sm:h-[70vh] sm:flex-none" data-testid="chat-panel">
      {!anyRunnerOnline ? (
        <p
          className="mb-3 shrink-0 rounded-md border border-amber-900/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-300"
          data-testid="no-runner-banner"
        >
          No runner is online right now — your message will wait here until one connects.
        </p>
      ) : null}

      <div className="flex-1 space-y-4 overflow-y-auto pr-1" data-testid="chat-messages">
        {messages.length === 0 ? (
          <p className="text-sm text-neutral-500">Say what you'd like built.</p>
        ) : null}
        {messages.map((m) => (
          <ChatMessageView
            key={m.id}
            appKey={appKey}
            message={m}
            createIssueFromDraft={createIssueFromDraft}
            confirmChatAction={confirmChatAction}
            rejectChatAction={rejectChatAction}
            threadId={thread.id}
            onDraftCreated={handleDraftCreated}
            onActionSettled={handleActionSettled}
          />
        ))}
        {thread.status === "awaiting_reply" ? (
          <p className="text-xs text-neutral-500" data-testid="thinking">
            assistant is thinking…
          </p>
        ) : null}
        <div ref={bottomRef} />
      </div>

      <div
        className="mt-3 flex shrink-0 items-center gap-1 text-xs text-neutral-600"
        data-testid="chat-connection"
      >
        <span
          className={`inline-block h-1.5 w-1.5 rounded-full ${
            connection === "live" ? "bg-emerald-400" : "bg-neutral-600"
          }`}
        />
        {connection === "live" ? "live" : connection === "connecting" ? "connecting…" : "reconnecting…"}
      </div>

      <div className="mt-2 flex shrink-0 gap-2">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={2}
          placeholder="Describe what you want…"
          aria-label="New message"
          className="min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500"
        />
        <button
          type="button"
          onClick={() => void send()}
          disabled={sending || !input.trim()}
          className="min-h-11 shrink-0 rounded-md bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100 hover:bg-neutral-700 disabled:opacity-50 sm:min-h-0"
        >
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      {error ? (
        <p className="mt-1 text-xs text-red-400" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ChatMessageView({
  appKey,
  message,
  threadId,
  createIssueFromDraft,
  confirmChatAction,
  rejectChatAction,
  onDraftCreated,
  onActionSettled,
}: {
  appKey: string;
  message: ChatMessageDto;
  threadId: string;
  createIssueFromDraft: (
    threadId: string,
    messageId: number,
  ) => Promise<{ error?: string; issueRef?: string }>;
  confirmChatAction: (
    actionId: string,
  ) => Promise<{ error?: string; resultRef?: string | null; resultSummary?: string | null }>;
  rejectChatAction: (actionId: string) => Promise<{ error?: string }>;
  onDraftCreated: (messageId: number, issueRef: string) => void;
  onActionSettled: (messageId: number, actionId: string, patch: Partial<ChatActionDto>) => void;
}) {
  const isAssistant = message.role === "assistant";
  return (
    <div
      className={`rounded-lg border p-3 text-sm ${
        isAssistant ? "border-sky-900/60 bg-sky-950/20" : "border-neutral-800 bg-neutral-900"
      }`}
      data-testid="chat-message"
      data-role={message.role}
    >
      <div className="mb-1 text-xs text-neutral-500">
        <Actor actor={message.createdBy} />
      </div>
      <p className="whitespace-pre-wrap text-neutral-200">{message.content}</p>
      {message.draft ? (
        <DraftCard
          appKey={appKey}
          threadId={threadId}
          messageId={message.id}
          draft={message.draft}
          status={message.draftStatus}
          issueRef={message.draftIssueRef}
          createIssueFromDraft={createIssueFromDraft}
          onCreated={onDraftCreated}
        />
      ) : null}
      {message.actions.map((action) => (
        <ActionCard
          key={action.id}
          messageId={message.id}
          action={action}
          confirmChatAction={confirmChatAction}
          rejectChatAction={rejectChatAction}
          onSettled={onActionSettled}
        />
      ))}
    </div>
  );
}

/** Human-readable title + detail for a proposed action (PM-56), by kind. */
function describeAction(action: ChatActionDto["action"]): { title: string; detail: string | null } {
  switch (action.kind) {
    case "update_issue": {
      const fields = Object.entries(action.fields)
        .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
        .join(", ");
      return { title: `Update ${action.ref}`, detail: fields || null };
    }
    case "add_comment":
      return { title: `Comment on ${action.ref}`, detail: action.body };
    case "create_issue":
      return { title: `Create issue: ${action.draft.title}`, detail: action.draft.description };
    case "reset_attempts":
      return { title: `Reset attempts on ${action.ref}`, detail: null };
    case "set_runner_pause":
      return {
        title: action.paused ? "Pause runners" : "Resume runners",
        detail: action.reason ?? null,
      };
  }
}

function ActionCard({
  messageId,
  action,
  confirmChatAction,
  rejectChatAction,
  onSettled,
}: {
  messageId: number;
  action: ChatActionDto;
  confirmChatAction: (
    actionId: string,
  ) => Promise<{ error?: string; resultRef?: string | null; resultSummary?: string | null }>;
  rejectChatAction: (actionId: string) => Promise<{ error?: string }>;
  onSettled: (messageId: number, actionId: string, patch: Partial<ChatActionDto>) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { title, detail } = describeAction(action.action);

  async function onConfirm() {
    setPending(true);
    setError(null);
    const result = await confirmChatAction(action.id);
    setPending(false);
    if (result.error) setError(result.error);
    else {
      onSettled(messageId, action.id, {
        status: "executed",
        resultRef: result.resultRef ?? null,
        resultSummary: result.resultSummary ?? null,
      });
    }
  }

  async function onReject() {
    setPending(true);
    setError(null);
    const result = await rejectChatAction(action.id);
    setPending(false);
    if (result.error) setError(result.error);
    else onSettled(messageId, action.id, { status: "rejected" });
  }

  return (
    <div className="mt-3 rounded-md border border-neutral-700 bg-neutral-950 p-3" data-testid="action-card">
      <h3 className="font-medium text-neutral-100" data-testid="action-title">
        {title}
      </h3>
      {detail ? <p className="mt-1 whitespace-pre-wrap text-neutral-400">{detail}</p> : null}

      {action.status === "executed" ? (
        <p className="mt-2 text-sm text-emerald-300" data-testid="action-executed">
          Done{action.resultRef ? ` — ` : ""}
          {action.resultRef ? (
            <Link href={`/issues/${action.resultRef}`} className="underline">
              {action.resultRef}
            </Link>
          ) : null}
          {action.resultSummary ? `: ${action.resultSummary}` : ""}
        </p>
      ) : action.status === "rejected" ? (
        <p className="mt-2 text-sm text-neutral-500" data-testid="action-rejected">
          Rejected
        </p>
      ) : (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={() => void onConfirm()}
            disabled={pending}
            className="rounded-md bg-emerald-800 px-3 py-1.5 text-sm text-emerald-50 hover:bg-emerald-700 disabled:opacity-50"
            data-testid="confirm-action-button"
          >
            {pending ? "Working…" : "Confirm"}
          </button>
          <button
            type="button"
            onClick={() => void onReject()}
            disabled={pending}
            className="rounded-md border border-neutral-700 px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-900 disabled:opacity-50"
            data-testid="reject-action-button"
          >
            Reject
          </button>
        </div>
      )}
      {error ? (
        <p className="mt-1 text-xs text-red-400" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DraftCard({
  appKey,
  threadId,
  messageId,
  draft,
  status,
  issueRef,
  createIssueFromDraft,
  onCreated,
}: {
  appKey: string;
  threadId: string;
  messageId: number;
  draft: IssueDraft;
  status: ChatMessageDto["draftStatus"];
  issueRef: string | null;
  createIssueFromDraft: (
    threadId: string,
    messageId: number,
  ) => Promise<{ error?: string; issueRef?: string }>;
  onCreated: (messageId: number, issueRef: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onCreate() {
    setPending(true);
    setError(null);
    const result = await createIssueFromDraft(threadId, messageId);
    setPending(false);
    if (result.error) setError(result.error);
    else if (result.issueRef) onCreated(messageId, result.issueRef);
  }

  return (
    <div className="mt-3 rounded-md border border-neutral-700 bg-neutral-950 p-3" data-testid="draft-card">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 font-medium text-neutral-100" data-testid="draft-title">
          {draft.title}
        </h3>
        <span className={`shrink-0 text-xs ${RISK_STYLE[draft.riskLevel]}`}>{draft.riskLevel} risk</span>
      </div>
      <p className="mb-2 text-xs text-neutral-500">{PRIORITY_LABEL[draft.priority]} priority</p>
      <p className="mb-2 whitespace-pre-wrap text-neutral-300">{draft.description}</p>
      <h4 className="mb-1 text-xs uppercase tracking-wide text-neutral-500">Acceptance criteria</h4>
      <ul className="mb-2 list-inside list-disc text-neutral-300" data-testid="draft-acceptance-criteria">
        {draft.acceptanceCriteria.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      {draft.labels.length ? (
        <div className="mb-2 flex flex-wrap gap-1">
          {draft.labels.map((l) => (
            <span key={l} className="rounded bg-neutral-800 px-1.5 py-0.5 text-xs text-neutral-300">
              {l}
            </span>
          ))}
        </div>
      ) : null}
      {draft.dependencies.length ? (
        <p className="mb-2 text-xs text-neutral-500" data-testid="draft-dependencies">
          Suggested dependencies: {draft.dependencies.join(", ")}
        </p>
      ) : null}

      {status === "created" && issueRef ? (
        <p className="text-sm text-emerald-300" data-testid="draft-created">
          Created{" "}
          <Link href={`/issues/${issueRef}`} className="underline">
            {issueRef}
          </Link>
        </p>
      ) : (
        <button
          type="button"
          onClick={() => void onCreate()}
          disabled={pending}
          className="min-h-11 rounded-md bg-emerald-800 px-3 py-1.5 text-sm text-emerald-50 hover:bg-emerald-700 disabled:opacity-50 sm:min-h-0"
          data-testid="create-issue-button"
        >
          {pending ? "Creating…" : `Create in ${appKey}`}
        </button>
      )}
      {error ? (
        <p className="mt-1 text-xs text-red-400" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Actor({ actor }: { actor: string }) {
  const { kind, name } = parseActor(actor);
  return (
    <span className={kind === "agent" ? "text-sky-300" : "text-neutral-200"}>
      {kind === "agent" ? "🤖 " : ""}
      {name}
    </span>
  );
}
