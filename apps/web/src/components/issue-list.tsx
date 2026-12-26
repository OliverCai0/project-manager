import type { IssueDto } from "@pm/api";
import Link from "next/link";
import { PRIORITY_LABEL, STATE_STYLE, stateLabel } from "@/lib/ui";

/** Issue rows shared by the home and app pages, with a clear empty state. */
export function IssueList({ issues, filtered }: { issues: IssueDto[]; filtered: boolean }) {
  return (
    <ul className="divide-y divide-neutral-800 rounded-lg border border-neutral-800">
      {issues.map((issue) => (
        <li key={issue.id}>
          {/* Stacked card below sm (readable on a phone); original single-row layout at sm+. */}
          <Link
            href={`/issues/${issue.ref}`}
            data-testid="issue-row"
            className="flex flex-col gap-1 px-4 py-3 text-sm hover:bg-neutral-900 sm:flex-row sm:items-center sm:gap-3 sm:py-2.5"
          >
            <span className="font-mono text-xs text-neutral-500 sm:w-16 sm:shrink-0">{issue.ref}</span>
            <span className="min-w-0 text-neutral-200 sm:flex-1 sm:truncate">{issue.title}</span>
            <span className="text-xs text-neutral-500 sm:w-16">{PRIORITY_LABEL[issue.priority]}</span>
            <span
              className={`self-start rounded px-2 py-0.5 text-xs sm:self-auto ${STATE_STYLE[issue.state]}`}
            >
              {stateLabel(issue.state)}
            </span>
          </Link>
        </li>
      ))}
      {issues.length === 0 ? (
        <li data-testid="empty-issues" className="px-4 py-3 text-sm text-neutral-500">
          {filtered ? "No issues match the current filters." : "No issues."}
        </li>
      ) : null}
    </ul>
  );
}
