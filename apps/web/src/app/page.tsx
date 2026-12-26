import { computeInbox, listApps } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getOwnerLogin, signOut } from "@/auth";
import { PaletteButton } from "@/components/command-palette";
import { FilterBar } from "@/components/filter-bar";
import { IssueList } from "@/components/issue-list";
import { filterFormValues, hasActiveFilters, parseIssueFilters } from "@/lib/issue-filters";
import { listIssuesSafe } from "@/lib/list-issues";

export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");

  const sp = await searchParams;
  const filters = parseIssueFilters(sp, { defaultLimit: 100 });
  const db = getDb();
  const [apps, inbox] = await Promise.all([listApps(db), computeInbox(db)]);
  const issuesByApp = await Promise.all(apps.map((a) => listIssuesSafe(db, a.key, filters)));

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-2 sm:mb-8">
        <h1 className="text-xl font-semibold text-neutral-100">Project Manager</h1>
        <div className="flex flex-1 flex-wrap items-center gap-x-4 gap-y-2 sm:ml-auto sm:flex-initial">
          <PaletteButton />
          <Link href="/metrics" className="text-sm text-neutral-400 hover:text-neutral-100">
            Metrics
          </Link>
          <Link
            href="/inbox"
            className="text-sm text-neutral-400 hover:text-neutral-100"
            data-testid="nav-inbox"
          >
            Inbox
            {inbox.count ? (
              <span className="ml-1 rounded-full bg-amber-600 px-1.5 py-0.5 text-[10px] font-semibold text-neutral-950">
                {inbox.count}
              </span>
            ) : null}
          </Link>
          <Link href="/digest" className="text-sm text-neutral-400 hover:text-neutral-100">
            Digest
          </Link>
          <Link href="/alerts" className="text-sm text-neutral-400 hover:text-neutral-100">
            Alerts
          </Link>
          <Link href="/runners" className="text-sm text-neutral-400 hover:text-neutral-100">
            Runners
          </Link>
          <Link href="/infra" className="text-sm text-neutral-400 hover:text-neutral-100">
            Infra
          </Link>
          <Link href="/settings" className="text-sm text-neutral-400 hover:text-neutral-100">
            Settings
          </Link>
          <form
            action={async () => {
              "use server";
              await signOut({ redirectTo: "/signin" });
            }}
            className="flex items-center gap-3"
          >
            <span className="text-sm text-neutral-400">{login}</span>
            <button type="submit" className="text-sm text-neutral-400 hover:text-neutral-100">
              Sign out
            </button>
          </form>
        </div>
      </header>

      <FilterBar values={filterFormValues(sp)} />

      {apps.length === 0 ? (
        <p className="text-neutral-400">
          No apps yet. Create one via <code className="text-neutral-200">POST /api/v1/apps</code>.
        </p>
      ) : null}

      {apps.map((app, i) => (
        <section key={app.id} className="mb-10">
          <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-2">
            <h2 className="min-w-0 text-lg font-medium text-neutral-100">
              <Link href={`/apps/${app.key}`} className="hover:underline">
                {app.name}
              </Link>
            </h2>
            <span className="font-mono text-xs text-neutral-500">{app.key}</span>
            <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-xs text-neutral-400">
              trust {app.trustLevel}
            </span>
            <Link
              href={`/apps/${app.key}/issues/new`}
              className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1.5 text-xs text-neutral-300 hover:bg-neutral-900"
            >
              New issue
            </Link>
          </div>
          <IssueList issues={issuesByApp[i] ?? []} filtered={hasActiveFilters(filters)} />
        </section>
      ))}
    </main>
  );
}
