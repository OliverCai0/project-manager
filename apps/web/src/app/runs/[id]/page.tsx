import { ApiError, getRun, listRunEvents } from "@pm/api";
import { getDb } from "@pm/db";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { getOwnerLogin } from "@/auth";
import { RunTimeline } from "@/components/run-timeline";
import { RunUsageSummary } from "@/components/run-usage";
import type { RunDto, RunEventDto } from "@/lib/run-stream";
import { formatTime, parseActor } from "@/lib/ui";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { id } = await params;
  return { title: `Run ${id.slice(0, 8)} · Project Manager` };
}

async function loadRun(id: string) {
  if (!UUID_RE.test(id)) notFound();
  try {
    return await getRun(getDb(), id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }
}

export default async function RunPage({ params }: Params) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const id = decodeURIComponent((await params).id);
  const run = await loadRun(id);
  const events = await listRunEvents(getDb(), run.id);

  const initialRun: RunDto = {
    id: run.id,
    status: run.status,
    agent: run.agent,
    attempt: run.attempt,
    branch: run.branch,
    prUrl: run.prUrl,
    summary: run.summary,
    error: run.error,
    runnerName: run.runnerName,
    profile: run.profile,
    model: run.model,
    usage: run.usage,
    issueRef: run.issueRef,
    issueTitle: run.issueTitle,
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
  };
  const initialEvents: RunEventDto[] = events.map((e) => ({
    id: e.id,
    runId: e.runId,
    type: e.type,
    message: e.message,
    data: e.data,
    createdAt: e.createdAt.toISOString(),
  }));

  return (
    <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
      <nav className="mb-6 text-sm text-neutral-500">
        <Link href="/" className="hover:text-neutral-200">
          ← All issues
        </Link>
        <span className="mx-2">/</span>
        <Link href={`/issues/${run.issueRef}`} className="hover:text-neutral-200">
          {run.issueRef} {run.issueTitle}
        </Link>
      </nav>

      <header className="mb-8">
        <div className="mb-1 break-all font-mono text-sm text-neutral-500" data-testid="run-id">
          run {run.id}
        </div>
        <h1 className="break-words text-lg font-semibold text-neutral-100 sm:text-2xl">
          {run.issueRef}: {run.issueTitle}
        </h1>
      </header>

      <div className="grid gap-8 sm:gap-10 md:grid-cols-[1fr_260px]">
        <section className="min-w-0">
          <h2 className="mb-3 text-sm font-medium text-neutral-400">Timeline</h2>
          <RunTimeline initialRun={initialRun} initialEvents={initialEvents} />
        </section>

        <aside className="space-y-4 text-sm" data-testid="run-meta">
          <Field label="Agent">{parseActor(run.agent).name}</Field>
          <Field label="Runner">{run.runnerName ?? "—"}</Field>
          <Field label="Profile">{run.profile ?? "—"}</Field>
          <Field label="Model">
            {run.model ? <code className="break-all font-mono text-xs">{run.model}</code> : "—"}
          </Field>
          <Field label="Attempt">{run.attempt}</Field>
          <Field label="Usage (notional)">
            <RunUsageSummary usage={run.usage} />
          </Field>
          <Field label="Branch">
            {run.branch ? <code className="break-all font-mono text-xs">{run.branch}</code> : "—"}
          </Field>
          <Field label="PR">
            {run.prUrl ? (
              <a
                href={run.prUrl}
                className="break-all text-sky-300 hover:underline"
                rel="noopener noreferrer"
              >
                {run.prUrl}
              </a>
            ) : (
              "—"
            )}
          </Field>
          <Field label="Claimed">{formatTime(run.createdAt)}</Field>
          <Field label="Started">{run.startedAt ? formatTime(run.startedAt) : "—"}</Field>
          <Field label="Finished">{run.finishedAt ? formatTime(run.finishedAt) : "—"}</Field>
        </aside>
      </div>
    </main>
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
