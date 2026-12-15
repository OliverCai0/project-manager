import type { IssueDto } from "@pm/api";
import Link from "next/link";
import { PRIORITY_LABEL, STATE_STYLE, stateLabel } from "@/lib/ui";

/** Issue rows shared by the home and app pages, with a clear empty state. */
export function IssueList({ issues, filtered }: { issues: IssueDto[]; filtered: boolean }) {
  return (
    <ul className="divide-y divide-neutral-800 rounded-lg border border-neutral-800">
      {issues.map((issue) => (
        <li key={issue.id}>
          <Link
            href={`/issues/${issue.ref}`}
            data-testid="issue-row"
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
      {issues.length === 0 ? (
        <li data-testid="empty-issues" className="px-4 py-3 text-sm text-neutral-500">
          {filtered ? "No issues match the current filters." : "No issues."}
        </li>
      ) : null}
    </ul>
  );
}
