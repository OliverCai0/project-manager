import { computeInbox } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import {
  confirmChatActionAction,
  createIssueFromDraftAction,
  rejectChatActionAction,
} from "@/app/actions/chat";
import { resetAttemptsAction } from "@/app/actions/issues";
import { getOwnerLogin } from "@/auth";
import { InboxButton } from "@/components/inbox-buttons";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

/** Approvals inbox (PM-67): everything waiting on the owner, with one-tap actions. */
export default async function InboxPage() {
  if (!(await getOwnerLogin())) redirect("/signin");
  const inbox = await computeInbox(getDb());

  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-3">
        <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-200">
          ← Issues
        </Link>
        <h1 className="text-xl font-semibold text-neutral-100">Inbox</h1>
        <span
          data-testid="inbox-count"
          className="rounded bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300"
        >
          {inbox.count}
        </span>
      </header>

      {inbox.count === 0 ? (
        <p className="rounded-lg border border-neutral-800 px-4 py-6 text-center text-sm text-neutral-400">
          Nothing needs you right now.
        </p>
      ) : null}

      <Section title="Chat proposals" testId="inbox-proposals" n={inbox.proposals.length}>
        {inbox.proposals.map((p) => (
          <Row key={p.id} testId={`inbox-proposal-${p.id}`} meta={`${p.appKey} · ${formatTime(p.createdAt)}`}>
            <span className="text-sm text-neutral-100">{p.summary}</span>
            <Actions>
              <InboxButton label="Confirm" tone="good" run={confirmChatActionAction.bind(null, p.id)} />
              <InboxButton label="Reject" tone="bad" run={rejectChatActionAction.bind(null, p.id)} />
              <Link
                href={`/apps/${p.appKey}/chat/${p.threadId}`}
                className="self-center text-xs text-neutral-500 hover:text-neutral-200"
              >
                Open chat
              </Link>
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Issue drafts" testId="inbox-drafts" n={inbox.drafts.length}>
        {inbox.drafts.map((d) => (
          <Row
            key={d.messageId}
            testId={`inbox-draft-${d.messageId}`}
            meta={`${d.appKey} · ${formatTime(d.createdAt)}`}
          >
            <span className="text-sm text-neutral-100">{d.title}</span>
            <Actions>
              <InboxButton
                label="Create issue"
                tone="good"
                run={createIssueFromDraftAction.bind(null, d.threadId, d.messageId)}
              />
              <Link
                href={`/apps/${d.appKey}/chat/${d.threadId}`}
                className="self-center text-xs text-neutral-500 hover:text-neutral-200"
              >
                Open chat
              </Link>
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="PRs waiting for review" testId="inbox-reviews" n={inbox.reviews.length}>
        {inbox.reviews.map((r) => (
          <Row
            key={r.ref}
            testId={`inbox-review-${r.ref}`}
            meta={`${r.riskLevel} risk · ${formatTime(r.updatedAt)}`}
          >
            <IssueLink issueRef={r.ref} title={r.title} />
            <Actions>
              {r.prUrl ? (
                <a
                  href={r.prUrl}
                  className="self-center text-xs text-neutral-300 underline hover:text-neutral-100"
                >
                  Open PR
                </a>
              ) : null}
              <span className="self-center text-xs text-neutral-500">
                or ask Remote Control: “review and merge {r.ref}”
              </span>
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Blocked" testId="inbox-blocked" n={inbox.blocked.length}>
        {inbox.blocked.map((b) => (
          <Row key={b.ref} testId={`inbox-blocked-${b.ref}`} meta={`${b.attemptCount ?? 0} attempts`}>
            <IssueLink issueRef={b.ref} title={b.title} />
            <Actions>
              <form action={resetAttemptsAction.bind(null, b.ref)}>
                <button
                  type="submit"
                  className="min-h-11 rounded-md border border-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-900 sm:min-h-0"
                >
                  Reset attempts & unblock
                </button>
              </form>
            </Actions>
          </Row>
        ))}
      </Section>

      <Section title="Needs you" testId="inbox-needs-owner" n={inbox.needsOwner.length}>
        {inbox.needsOwner.map((n) => (
          <Row key={n.ref} testId={`inbox-needs-owner-${n.ref}`} meta={formatTime(n.updatedAt)}>
            <IssueLink issueRef={n.ref} title={n.title} />
          </Row>
        ))}
      </Section>
    </main>
  );
}

function Section({
  title,
  n,
  testId,
  children,
}: {
  title: string;
  n: number;
  testId: string;
  children: ReactNode;
}) {
  if (n === 0) return null;
  return (
    <section className="mb-8" data-testid={testId}>
      <h2 className="mb-2 text-sm font-semibold text-neutral-200">
        {title} <span className="text-neutral-500">({n})</span>
      </h2>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

function Row({ meta, testId, children }: { meta: string; testId: string; children: ReactNode }) {
  return (
    <li data-testid={testId} className="rounded-lg border border-neutral-800 px-4 py-3">
      <div className="flex flex-col gap-2">{children}</div>
      <p className="mt-2 font-mono text-[10px] text-neutral-600">{meta}</p>
    </li>
  );
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap gap-2">{children}</div>;
}

function IssueLink({ issueRef, title }: { issueRef: string; title: string }) {
  return (
    <Link href={`/issues/${issueRef}`} className="text-sm text-neutral-100 hover:underline">
      <span className="mr-2 font-mono text-xs text-neutral-500">{issueRef}</span>
      {title}
    </Link>
  );
}
