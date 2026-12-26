import { ApiError, getAppByKey } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { setIssueStateAction } from "@/app/actions/issues";
import { getOwnerLogin } from "@/auth";
import { FilterBar } from "@/components/filter-bar";
import { StateSelect } from "@/components/state-select";
import { boardColumns, groupByState } from "@/lib/board";
import { filterFormValues, parseIssueFilters } from "@/lib/issue-filters";
import { listIssuesSafe } from "@/lib/list-issues";
import { PRIORITY_LABEL, RISK_STYLE, STATE_STYLE, stateLabel } from "@/lib/ui";

export const dynamic = "force-dynamic";

const BOARD_LIMIT = 200;

/** Board view (PM-6): one column per state, same URL filters as the list. */
export default async function BoardPage({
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

  const filters = parseIssueFilters(sp, { defaultLimit: BOARD_LIMIT });
  const columns = boardColumns(filters.state);
  const issues = await listIssuesSafe(db, app.key, { ...filters, state: columns, limit: BOARD_LIMIT });
  const grouped = groupByState(issues, columns);

  return (
    <main className="mx-auto max-w-[96rem] px-4 py-6 sm:px-6 sm:py-10">
      <div className="mb-2">
        <Link href={`/apps/${app.key}`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← {app.name}
        </Link>
      </div>
      <header className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-2">
        <h1 className="text-xl font-semibold text-neutral-100">Board</h1>
        <span className="font-mono text-xs text-neutral-500">{app.key}</span>
        <Link
          href={`/apps/${app.key}`}
          className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
        >
          List view
        </Link>
      </header>

      <FilterBar values={filterFormValues(sp)} />

      {issues.length >= BOARD_LIMIT ? (
        <p className="mb-3 text-xs text-amber-300">
          Showing the first {BOARD_LIMIT} issues — narrow the filters to see the rest.
        </p>
      ) : null}

      {/* Columns scroll horizontally (snapping) on phones; a grid on wide screens. */}
      <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-4 lg:mx-0 lg:grid lg:grid-cols-6 lg:overflow-visible lg:px-0">
        {columns.map((state) => (
          <section
            key={state}
            data-testid={`board-column-${state}`}
            className="w-[85vw] max-w-xs shrink-0 snap-start rounded-lg border border-neutral-800 bg-neutral-950 lg:w-auto lg:max-w-none"
          >
            <header className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2">
              <span className={`rounded px-1.5 py-0.5 text-xs ${STATE_STYLE[state]}`}>
                {stateLabel(state)}
              </span>
              <span className="ml-auto text-xs text-neutral-500">{grouped[state].length}</span>
            </header>
            <ul className="space-y-2 p-2">
              {grouped[state].length === 0 ? (
                <li className="px-1 py-2 text-xs text-neutral-600">No issues</li>
              ) : (
                grouped[state].map((i) => (
                  <li
                    key={i.id}
                    data-testid={`board-card-${i.ref}`}
                    className="rounded-md border border-neutral-800 bg-neutral-900 p-2.5"
                  >
                    <Link href={`/issues/${i.ref}`} className="block">
                      <span className="font-mono text-[11px] text-neutral-500">{i.ref}</span>
                      <span className="mt-0.5 block text-sm leading-snug text-neutral-100">{i.title}</span>
                    </Link>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                      {i.priority ? (
                        <span className="text-neutral-400">{PRIORITY_LABEL[i.priority]}</span>
                      ) : null}
                      <span className={`rounded px-1.5 py-0.5 ${RISK_STYLE[i.riskLevel]}`}>
                        {i.riskLevel}
                      </span>
                      {i.assignee ? <span className="truncate text-neutral-500">{i.assignee}</span> : null}
                      <div className="ml-auto">
                        <StateSelect
                          key={i.state}
                          state={i.state}
                          action={setIssueStateAction.bind(null, i.ref)}
                        />
                      </div>
                    </div>
                  </li>
                ))
              )}
            </ul>
          </section>
        ))}
      </div>
    </main>
  );
}
