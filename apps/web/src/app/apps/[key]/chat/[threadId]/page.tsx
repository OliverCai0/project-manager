import { ApiError, getAppByKey, getChatThread, listChatMessages, listRunners } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  confirmChatActionAction,
  createIssueFromDraftAction,
  postMessageAction,
  rejectChatActionAction,
} from "@/app/actions/chat";
import { getOwnerLogin } from "@/auth";
import { ChatPanel } from "@/components/chat-panel";
import type { ChatMessageDto, ChatThreadDto } from "@/lib/chat-stream";

export const dynamic = "force-dynamic";

export default async function ChatThreadPage({
  params,
}: {
  params: Promise<{ key: string; threadId: string }>;
}) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key, threadId } = await params;
  const db = getDb();
  const app = await getAppByKey(db, key).catch((err) => {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  });
  const thread = await getChatThread(db, threadId).catch((err) => {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) notFound();
    throw err;
  });
  if (thread.appKey !== app.key) notFound();

  const [messages, runners] = await Promise.all([listChatMessages(db, thread.id), listRunners(db)]);
  const anyRunnerOnline = runners.some((r) => r.online);

  const initialThread: ChatThreadDto = {
    id: thread.id,
    appKey: thread.appKey,
    title: thread.title,
    status: thread.status,
    createdBy: thread.createdBy,
    createdAt: thread.createdAt.toISOString(),
    updatedAt: thread.updatedAt.toISOString(),
  };
  const initialMessages: ChatMessageDto[] = messages.map((m) => ({
    id: m.id,
    threadId: m.threadId,
    role: m.role,
    content: m.content,
    draft: m.draft,
    draftStatus: m.draftStatus,
    draftIssueRef: m.draftIssueRef,
    actions: m.actions.map((a) => ({
      id: a.id,
      threadId: a.threadId,
      messageId: a.messageId,
      action: a.action,
      status: a.status,
      resultRef: a.resultRef,
      resultSummary: a.resultSummary,
      executedBy: a.executedBy,
      executedAt: a.executedAt?.toISOString() ?? null,
      createdBy: a.createdBy,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    })),
    createdBy: m.createdBy,
    createdAt: m.createdAt.toISOString(),
  }));

  return (
    // Fixed to the device viewport height on mobile so the composer stays pinned at the bottom
    // instead of scrolling off with the page; desktop keeps its normal document scroll.
    <main className="mx-auto flex h-dvh max-w-3xl flex-col px-4 py-4 sm:h-auto sm:px-6 sm:py-10">
      <div className="mb-2 shrink-0">
        <Link href={`/apps/${app.key}/chat`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Chat
        </Link>
      </div>
      <h1
        className="mb-4 shrink-0 truncate text-xl font-semibold text-neutral-100"
        data-testid="thread-title"
      >
        {thread.title ?? "Untitled thread"}
      </h1>
      <ChatPanel
        appKey={app.key}
        initialThread={initialThread}
        initialMessages={initialMessages}
        anyRunnerOnline={anyRunnerOnline}
        postMessage={postMessageAction}
        createIssueFromDraft={createIssueFromDraftAction}
        confirmChatAction={confirmChatActionAction}
        rejectChatAction={rejectChatActionAction}
      />
    </main>
  );
}
