import { ApiError, getAppByKey, listChatThreads } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createChatThreadAction } from "@/app/actions/chat";
import { getOwnerLogin } from "@/auth";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

export default async function ChatThreadsPage({ params }: { params: Promise<{ key: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key } = await params;
  const db = getDb();
  const app = await getAppByKey(db, key).catch((err) => {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  });
  const threads = await listChatThreads(db, app.key);

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-10">
      <div className="mb-2">
        <Link href={`/apps/${app.key}`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← {app.name}
        </Link>
      </div>
      <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-neutral-100">Chat</h1>
        <form action={createChatThreadAction.bind(null, app.key)}>
          <button
            type="submit"
            className="min-h-11 rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900 sm:min-h-0"
          >
            New thread
          </button>
        </form>
      </header>

      {threads.length === 0 ? (
        <p className="text-sm text-neutral-500" data-testid="no-threads">
          No threads yet. Start one to describe what you want built.
        </p>
      ) : (
        <ul
          className="divide-y divide-neutral-800 rounded-lg border border-neutral-800"
          data-testid="chat-threads"
        >
          {threads.map((t) => (
            <li key={t.id}>
              <Link
                href={`/apps/${app.key}/chat/${t.id}`}
                className="flex items-center gap-3 px-3 py-2.5 text-sm hover:bg-neutral-900"
              >
                <span className="min-w-0 flex-1 truncate text-neutral-200">
                  {t.title ?? "Untitled thread"}
                </span>
                <span className="shrink-0 text-xs text-neutral-500">{formatTime(t.updatedAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
