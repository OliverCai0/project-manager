import { listApps, listIssues } from "@pm/api";
import { getDb } from "@pm/db";
import type { IssueState } from "@pm/shared";
import { redirect } from "next/navigation";
import { auth, signOut } from "@/auth";

export const dynamic = "force-dynamic";

const STATE_STYLE: Record<IssueState, string> = {
  backlog: "bg-neutral-800 text-neutral-400",
  todo: "bg-neutral-700 text-neutral-200",
  in_progress: "bg-amber-950 text-amber-300",
  in_review: "bg-violet-950 text-violet-300",
  blocked: "bg-red-950 text-red-300",
  done: "bg-emerald-950 text-emerald-300",
  cancelled: "bg-neutral-900 text-neutral-500 line-through",
};

const PRIORITY_LABEL = ["—", "Urgent", "High", "Medium", "Low"];

export default async function Home() {
  const session = await auth();
  if (!session?.user?.login) redirect("/signin");

  const db = getDb();
  const apps = await listApps(db);
  const issuesByApp = await Promise.all(apps.map((a) => listIssues(db, a.key, { limit: 100 })));

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <header className="mb-8 flex items-center justify-between">
        <h1 className="text-xl font-semibold text-neutral-100">Project Manager</h1>
        <form
          action={async () => {
            "use server";
            await signOut({ redirectTo: "/signin" });
          }}
        >
          <span className="mr-3 text-sm text-neutral-400">{session.user.login}</span>
          <button type="submit" className="text-sm text-neutral-400 hover:text-neutral-100">
            Sign out
          </button>
        </form>
      </header>

      {apps.length === 0 ? (
        <p className="text-neutral-400">
          No apps yet. Create one via <code className="text-neutral-200">POST /api/v1/apps</code>.
        </p>
      ) : null}

      {apps.map((app, i) => (
        <section key={app.id} className="mb-10">
          <div className="mb-3 flex items-baseline gap-3">
            <h2 className="text-lg font-medium text-neutral-100">{app.name}</h2>
            <span className="font-mono text-xs text-neutral-500">{app.key}</span>
            <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-xs text-neutral-400">
              trust {app.trustLevel}
            </span>
          </div>
          <ul className="divide-y divide-neutral-800 rounded-lg border border-neutral-800">
            {(issuesByApp[i] ?? []).map((issue) => (
              <li key={issue.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                <span className="w-16 shrink-0 font-mono text-xs text-neutral-500">{issue.ref}</span>
                <span className="flex-1 truncate text-neutral-200">{issue.title}</span>
                <span className="w-16 text-xs text-neutral-500">{PRIORITY_LABEL[issue.priority]}</span>
                <span className={`rounded px-2 py-0.5 text-xs ${STATE_STYLE[issue.state]}`}>
                  {issue.state.replace("_", " ")}
                </span>
              </li>
            ))}
            {(issuesByApp[i] ?? []).length === 0 ? (
              <li className="px-4 py-3 text-sm text-neutral-500">No issues.</li>
            ) : null}
          </ul>
        </section>
      ))}
    </main>
  );
}
