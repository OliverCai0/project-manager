import { computeDigest, type Digest } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

/** Daily digest (PM-63): the last 24h at a glance — the morning phone notification links here. */
export default async function DigestPage() {
  if (!(await getOwnerLogin())) redirect("/signin");
  const d = await computeDigest(getDb());

  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-10">
      <header className="mb-2 flex flex-wrap items-center gap-3">
        <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-200">
          ← Issues
        </Link>
        <h1 className="text-xl font-semibold text-neutral-100">Daily digest</h1>
      </header>
      <p className="mb-6 text-xs text-neutral-500">
        Last 24 hours · {formatTime(d.since)} → {formatTime(d.until)}
      </p>

      <dl className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="digest-counts">
        <Count label="Shipped" n={d.shipped.length} />
        <Count label="Open PRs" n={d.openPrs.length} />
        <Count label="Blocked" n={d.blocked.length} />
        <Count label="Ready" n={d.readyCount} />
      </dl>

      <Section title="Shipped" testId="digest-shipped" items={d.shipped} empty="Nothing shipped." />
      <Section
        title="Open PRs"
        testId="digest-prs"
        items={d.openPrs.map((p) => ({
          ...p,
          note: p.waitingOn === "owner" ? "needs your review" : "merges on its own when green",
        }))}
        empty="No open PRs."
      />
      <Section title="Blocked" testId="digest-blocked" items={d.blocked} empty="Nothing blocked." />
      <Section
        title="Needs you"
        testId="digest-needs-owner"
        items={d.needsOwner}
        empty="Nothing waiting on you."
      />

      <section className="mb-8" data-testid="digest-incidents">
        <h2 className="mb-2 text-sm font-semibold text-neutral-200">Incidents</h2>
        {d.incidents.length === 0 ? (
          <p className="text-sm text-neutral-500">None.</p>
        ) : (
          <ul className="space-y-1 text-sm text-neutral-300">
            {d.incidents.map((i) => (
              <li key={`${i.title}-${String(i.firedAt)}`}>
                {i.title}{" "}
                <span className="font-mono text-xs text-neutral-500">
                  {formatTime(i.firedAt)}
                  {i.resolvedAt ? ` → resolved ${formatTime(i.resolvedAt)}` : " · ongoing"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {d.readyCount === 0 ? (
        <p className="rounded-md bg-neutral-900 px-3 py-2 text-sm text-neutral-300">
          The work queue is empty — move an issue to todo (or ask the chat to) to keep the runner busy.
        </p>
      ) : null}
    </main>
  );
}

function Count({ label, n }: { label: string; n: number }) {
  return (
    <div className="rounded-lg border border-neutral-800 px-3 py-2">
      <dt className="text-xs text-neutral-500">{label}</dt>
      <dd className="text-lg font-semibold text-neutral-100">{n}</dd>
    </div>
  );
}

type Item = Digest["shipped"][number] & { note?: string };

function Section({
  title,
  items,
  empty,
  testId,
}: {
  title: string;
  items: Item[];
  empty: string;
  testId: string;
}) {
  return (
    <section className="mb-8" data-testid={testId}>
      <h2 className="mb-2 text-sm font-semibold text-neutral-200">{title}</h2>
      {items.length === 0 ? (
        <p className="text-sm text-neutral-500">{empty}</p>
      ) : (
        <ul className="space-y-1.5">
          {items.map((i) => (
            <li key={i.ref} className="text-sm">
              <Link
                href={`/issues/${i.ref}`}
                className="font-mono text-xs text-neutral-400 hover:text-neutral-100"
              >
                {i.ref}
              </Link>{" "}
              <span className="text-neutral-200">{i.title}</span>
              {i.note ? <span className="ml-2 text-xs text-neutral-500">· {i.note}</span> : null}
              {i.prUrl ? (
                <a href={i.prUrl} className="ml-2 text-xs text-neutral-500 underline hover:text-neutral-200">
                  PR
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
