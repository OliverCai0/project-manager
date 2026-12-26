import {
  ApiError,
  type IssueDto,
  listBlocking,
  listComments,
  listDependencies,
  listIssueActivity,
  listRuns,
  listSubIssues,
  resolveIssue,
  resolveProfileForIssue,
} from "@pm/api";
import { getDb } from "@pm/db";
import type { IssueState } from "@pm/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { addCommentAction, resetAttemptsAction, setIssueStateAction } from "@/app/actions/issues";
import { getOwnerLogin } from "@/auth";
import { CommentForm } from "@/components/comment-form";
import { Markdown } from "@/components/markdown";
import { StateSelect } from "@/components/state-select";
import {
  formatTime,
  PRIORITY_LABEL,
  parseActor,
  RISK_STYLE,
  RUN_STATUS_STYLE,
  STATE_STYLE,
  stateLabel,
} from "@/lib/ui";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ ref: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { ref } = await params;
  return { title: `${decodeURIComponent(ref)} · Project Manager` };
}

async function loadIssue(ref: string): Promise<IssueDto> {
  try {
    return await resolveIssue(getDb(), ref);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) notFound();
    throw err;
  }
}

export default async function IssuePage({ params }: Params) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const ref = decodeURIComponent((await params).ref);
  const db = getDb();
  const issue = await loadIssue(ref);

  const [comments, deps, blocking, children, activity, parent, runs, routedProfile] = await Promise.all([
    listComments(db, issue.ref),
    listDependencies(db, issue.ref),
    listBlocking(db, issue.ref),
    listSubIssues(db, issue.ref),
    listIssueActivity(db, issue.id),
    issue.parentId ? resolveIssue(db, issue.parentId) : Promise.resolve(null),
    listRuns(db, { issueRef: issue.ref, limit: 20 }),
    resolveProfileForIssue(db, { labels: issue.labels, riskLevel: issue.riskLevel, appKey: issue.appKey }),
  ]);

  return (
    <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
      <nav className="mb-6 text-sm text-neutral-500">
        <Link href="/" className="hover:text-neutral-200">
          ← All issues
        </Link>
        {parent ? (
          <>
            <span className="mx-2">/</span>
            <Link href={`/issues/${parent.ref}`} className="hover:text-neutral-200">
              {parent.ref} {parent.title}
            </Link>
          </>
        ) : null}
      </nav>

      {/* Sticky on mobile so the primary actions stay reachable while scrolling a long issue. */}
      <header className="sticky top-0 z-10 -mx-4 mb-8 bg-neutral-950/95 px-4 py-3 backdrop-blur sm:static sm:mx-0 sm:bg-transparent sm:px-0 sm:py-0 sm:backdrop-blur-none">
        <div className="mb-1 font-mono text-sm text-neutral-500" data-testid="issue-ref">
          {issue.ref}
        </div>
        <div className="flex items-start justify-between gap-3">
          <h1 className="min-w-0 break-words text-lg font-semibold text-neutral-100 sm:text-2xl">
            {issue.title}
          </h1>
          <div className="flex shrink-0 items-center gap-2">
            <StateSelect
              key={issue.state}
              state={issue.state}
              action={setIssueStateAction.bind(null, issue.ref)}
            />
            <Link
              href={`/issues/${issue.ref}/edit`}
              className="rounded-md border border-neutral-800 px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-900"
            >
              Edit
            </Link>
          </div>
        </div>
      </header>

      <div className="grid gap-8 sm:gap-10 md:grid-cols-[1fr_260px]">
        <div className="min-w-0 space-y-8">
          <Section title="Description">
            {issue.description ? <Markdown>{issue.description}</Markdown> : <Empty>No description.</Empty>}
          </Section>

          <Section title="Acceptance criteria">
            {issue.acceptanceCriteria ? (
              <Markdown>{issue.acceptanceCriteria}</Markdown>
            ) : (
              <Empty>None yet — agents should add verifiable criteria before starting.</Empty>
            )}
          </Section>

          {children.length ? (
            <Section
              title={`Sub-issues (${children.filter((c) => c.state === "done").length}/${children.length} done)`}
            >
              <IssueList issues={children} />
            </Section>
          ) : null}

          {deps.blockedBy.length || blocking.length ? (
            <Section title="Dependencies">
              {deps.blockedBy.length ? (
                <>
                  <h3 className="mb-1 text-xs uppercase tracking-wide text-neutral-500">Blocked by</h3>
                  <IssueList issues={deps.blockedBy} />
                </>
              ) : null}
              {blocking.length ? (
                <>
                  <h3 className="mt-4 mb-1 text-xs uppercase tracking-wide text-neutral-500">Blocks</h3>
                  <IssueList issues={blocking} />
                </>
              ) : null}
            </Section>
          ) : null}

          {runs.length ? (
            <Section title={`Runs (${runs.length})`}>
              <ul
                className="divide-y divide-neutral-800 rounded-lg border border-neutral-800"
                data-testid="runs"
              >
                {runs.map((r) => (
                  <li key={r.id}>
                    <Link
                      href={`/runs/${r.id}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm hover:bg-neutral-900"
                    >
                      <span className="shrink-0 font-mono text-xs text-neutral-500">{r.id.slice(0, 8)}</span>
                      <span className="min-w-0 flex-1 truncate text-neutral-200">
                        attempt {r.attempt} · <Actor actor={r.agent} />
                        {r.runnerName ? ` on ${r.runnerName}` : ""}
                        {r.model ? ` · ${r.model}` : ""}
                      </span>
                      <span className="text-xs text-neutral-500">{formatTime(r.createdAt)}</span>
                      <span className={`rounded px-2 py-0.5 text-xs ${RUN_STATUS_STYLE[r.status]}`}>
                        {r.status}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          <Section title={`Comments (${comments.length})`}>
            {comments.length === 0 ? <Empty>No comments.</Empty> : null}
            <ol className="space-y-4">
              {comments.map((c) => (
                <li
                  key={c.id}
                  className={`rounded-lg border p-4 ${
                    parseActor(c.author).kind === "agent"
                      ? "border-sky-900/60 bg-sky-950/20"
                      : "border-neutral-800 bg-neutral-900"
                  }`}
                  data-testid="comment"
                >
                  <div className="mb-2 flex items-center gap-2 text-xs text-neutral-500">
                    <Actor actor={c.author} />
                    <span>·</span>
                    <time dateTime={new Date(c.createdAt).toISOString()}>{formatTime(c.createdAt)}</time>
                  </div>
                  <Markdown>{c.body}</Markdown>
                </li>
              ))}
            </ol>
            <div className="mt-4">
              <CommentForm action={addCommentAction.bind(null, issue.ref)} />
            </div>
          </Section>

          <Section title="Activity">
            <ol className="space-y-1.5 border-l border-neutral-800 pl-4 text-sm" data-testid="activity">
              {activity.map((a) => (
                <li key={a.id} className="text-neutral-400">
                  <Actor actor={a.actor} />{" "}
                  <span className="text-neutral-300">{describe(a.type, a.data)}</span>{" "}
                  <time className="text-xs text-neutral-600" dateTime={new Date(a.createdAt).toISOString()}>
                    {formatTime(a.createdAt)}
                  </time>
                </li>
              ))}
            </ol>
          </Section>
        </div>

        <aside className="space-y-4 text-sm" data-testid="issue-meta">
          <Field label="State">
            {/* The control that changes state lives in the sticky header above. */}
            <span
              className={`rounded px-2 py-0.5 text-xs ${STATE_STYLE[issue.state]}`}
              data-testid="issue-state"
            >
              {stateLabel(issue.state)}
            </span>
          </Field>
          <Field label="Priority">{PRIORITY_LABEL[issue.priority]}</Field>
          <Field label="Risk">
            <span className={RISK_STYLE[issue.riskLevel]}>{issue.riskLevel}</span>
          </Field>
          <Field label="Routed profile">
            <span data-testid="issue-routed-profile">
              <Link href="/settings" className="font-mono text-xs text-sky-300 hover:underline">
                {routedProfile.name}
              </Link>
              <span className="text-neutral-500"> ({routedProfile.model})</span>
            </span>
          </Field>
          <Field label="Assignee">{issue.assignee ? <Actor actor={issue.assignee} /> : "Unassigned"}</Field>
          <Field label="Labels">
            {issue.labels.length ? (
              <div className="flex flex-wrap gap-1">
                {issue.labels.map((l) => (
                  <span key={l} className="rounded bg-neutral-800 px-1.5 py-0.5 text-xs text-neutral-300">
                    {l}
                  </span>
                ))}
              </div>
            ) : (
              "—"
            )}
          </Field>
          <Field label="Parent">
            {parent ? (
              <Link href={`/issues/${parent.ref}`} className="text-sky-300 hover:underline">
                {parent.ref}
              </Link>
            ) : (
              "—"
            )}
          </Field>
          <Field label="Attempts">
            <div className="flex items-center gap-2">
              <span data-testid="issue-attempts">{issue.attemptCount}</span>
              {issue.infraCancelCount > 0 ? (
                <span className="text-xs text-neutral-500" data-testid="issue-infra-cancels">
                  infra cancels: {issue.infraCancelCount}
                </span>
              ) : null}
              {issue.attemptCount > 0 || issue.infraCancelCount > 0 ? (
                <form action={resetAttemptsAction.bind(null, issue.ref)}>
                  <button
                    type="submit"
                    className="rounded-md border border-neutral-800 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-900"
                    title="Give the runner fresh attempts at this issue"
                  >
                    {issue.state === "blocked" ? "Reset attempts & unblock" : "Reset attempts"}
                  </button>
                </form>
              ) : null}
            </div>
          </Field>
          <Field label="Created">
            <Actor actor={issue.createdBy} />
            <div className="text-xs text-neutral-500">{formatTime(issue.createdAt)}</div>
          </Field>
          <Field label="Updated">{formatTime(issue.updatedAt)}</Field>
        </aside>
      </div>
    </main>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-sm font-medium text-neutral-400">{title}</h2>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-0.5 text-xs uppercase tracking-wide text-neutral-500">{label}</div>
      <div className="text-neutral-200">{children}</div>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-neutral-500">{children}</p>;
}

function Actor({ actor }: { actor: string }) {
  const { kind, name } = parseActor(actor);
  return (
    <span
      className={
        kind === "agent" ? "text-sky-300" : kind === "user" ? "text-neutral-200" : "text-neutral-400"
      }
    >
      {kind === "agent" ? "🤖 " : ""}
      {name}
    </span>
  );
}

function IssueList({ issues }: { issues: { id: string; ref: string; title: string; state: IssueState }[] }) {
  return (
    <ul className="divide-y divide-neutral-800 rounded-lg border border-neutral-800">
      {issues.map((i) => (
        <li key={i.id}>
          <Link
            href={`/issues/${i.ref}`}
            className="flex flex-col gap-1 px-3 py-2.5 text-sm hover:bg-neutral-900 sm:flex-row sm:items-center sm:gap-3 sm:py-2"
          >
            <span className="font-mono text-xs text-neutral-500 sm:w-16 sm:shrink-0">{i.ref}</span>
            <span className="min-w-0 text-neutral-200 sm:flex-1 sm:truncate">{i.title}</span>
            <span className={`self-start rounded px-2 py-0.5 text-xs sm:self-auto ${STATE_STYLE[i.state]}`}>
              {stateLabel(i.state)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function describe(type: string, data: Record<string, unknown>): string {
  switch (type) {
    case "issue.created":
      return "created the issue";
    case "issue.state_changed": {
      const s = (data.changes as Record<string, { from: string; to: string }> | undefined)?.state;
      return s ? `moved ${stateLabel(s.from as never)} → ${stateLabel(s.to as never)}` : "changed state";
    }
    case "issue.updated": {
      const keys = Object.keys((data.changes as object) ?? {});
      return keys.length ? `updated ${keys.join(", ")}` : "updated the issue";
    }
    case "comment.created":
      return "commented";
    case "dependency.added":
      return `added blocker ${String(data.blockedBy ?? "")}`;
    case "dependency.removed":
      return `removed blocker ${String(data.blockedBy ?? "")}`;
    default:
      return type;
  }
}
