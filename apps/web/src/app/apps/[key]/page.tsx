import { ApiError, getAppByKey } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { PaletteButton } from "@/components/command-palette";
import { FilterBar } from "@/components/filter-bar";
import { IssueList } from "@/components/issue-list";
import { filterFormValues, hasActiveFilters, parseIssueFilters } from "@/lib/issue-filters";
import { listIssuesSafe } from "@/lib/list-issues";

export const dynamic = "force-dynamic";

export default async function AppPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key } = await params;
  const sp = await searchParams;
  const db = getDb();
  const app = await getAppByKey(db, key).catch((err) => {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  });
  const filters = parseIssueFilters(sp, { defaultLimit: 100 });
  const issues = await listIssuesSafe(db, app.key, filters);

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
      <div className="mb-2">
        <Link href="/" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← All apps
        </Link>
      </div>
      <header className="mb-6 flex flex-wrap items-baseline gap-x-3 gap-y-2">
        <h1 className="min-w-0 text-xl font-semibold text-neutral-100">{app.name}</h1>
        <span className="font-mono text-xs text-neutral-500">{app.key}</span>
        <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-xs text-neutral-400">
          trust {app.trustLevel}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <PaletteButton />
          <Link
            href={`/apps/${app.key}/board`}
            className="rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
          >
            Board
          </Link>
          <Link
            href={`/apps/${app.key}/chat`}
            className="rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
          >
            Chat
          </Link>
          <Link
            href={`/apps/${app.key}/docs`}
            className="rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
          >
            Docs
          </Link>
          <Link
            href={`/apps/${app.key}/issues/new`}
            className="rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
          >
            New issue
          </Link>
        </div>
      </header>

      <FilterBar values={filterFormValues(sp)} />
      <IssueList issues={issues} filtered={hasActiveFilters(filters)} />
    </main>
  );
}
