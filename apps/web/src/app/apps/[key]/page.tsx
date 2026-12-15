import { ApiError, getAppByKey, listIssues } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { FilterBar } from "@/components/filter-bar";
import { IssueList } from "@/components/issue-list";
import { hasActiveFilters, parseIssueFilters, type SearchParams } from "@/lib/issue-filters";

export const dynamic = "force-dynamic";

export default async function AppPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams: Promise<SearchParams>;
}) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key } = await params;
  const sp = await searchParams;

  const db = getDb();
  const app = await getAppByKey(db, key).catch((err) => {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  });
  const issues = await listIssues(db, app.key, parseIssueFilters(sp));

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-6">
        <Link href="/" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← All apps
        </Link>
      </div>
      <div className="mb-6 flex items-baseline gap-3">
        <h1 className="text-xl font-semibold text-neutral-100">{app.name}</h1>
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

      <FilterBar />
      <IssueList issues={issues} filtered={hasActiveFilters(sp)} />
    </main>
  );
}
