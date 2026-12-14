import { listApps, listIssues } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getOwnerLogin, signOut } from "@/auth";
import { PRIORITY_LABEL, STATE_STYLE, stateLabel } from "@/lib/ui";

export const dynamic = "force-dynamic";

export default async function Home() {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");

  const db = getDb();
  const apps = await listApps(db);
  const issuesByApp = await Promise.all(apps.map((a) => listIssues(db, a.key, { limit: 100 })));

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <header className="mb-8 flex items-center justify-between">
        <h1 className="text-xl font-semibold text-neutral-100">Project Manager</h1>
        <Link href="/runners" className="ml-auto mr-4 text-sm text-neutral-400 hover:text-neutral-100">
          Runners
        </Link>
        <form
          action={async () => {
            "use server";
            await signOut({ redirectTo: "/signin" });
          }}
        >
          <span className="mr-3 text-sm text-neutral-400">{login}</span>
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
            <Link
              href={`/apps/${app.key}/issues/new`}
              className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
            >
              New issue
            </Link>
          </div>
          <ul className="divide-y divide-neutral-800 rounded-lg border border-neutral-800">
            {(issuesByApp[i] ?? []).map((issue) => (
              <li key={issue.id}>
                <Link
                  href={`/issues/${issue.ref}`}
                  className="flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-neutral-900"
                >
                  <span className="w-16 shrink-0 font-mono text-xs text-neutral-500">{issue.ref}</span>
                  <span className="flex-1 truncate text-neutral-200">{issue.title}</span>
                  <span className="w-16 text-xs text-neutral-500">{PRIORITY_LABEL[issue.priority]}</span>
                  <span className={`rounded px-2 py-0.5 text-xs ${STATE_STYLE[issue.state]}`}>
                    {stateLabel(issue.state)}
                  </span>
                </Link>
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
