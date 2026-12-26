import { countUndelivered, listAlerts } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { runAlertCheckAction } from "@/app/actions/alerts";
import { getOwnerLogin } from "@/auth";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

export default async function AlertsPage() {
  if (!(await getOwnerLogin())) redirect("/signin");

  const db = getDb();
  const [list, undelivered] = await Promise.all([listAlerts(db, { limit: 100 }), countUndelivered(db)]);
  const firing = list.filter((a) => a.status === "firing");
  const resolved = list.filter((a) => a.status === "resolved");

  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-3">
        <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-200">
          ← Issues
        </Link>
        <h1 className="text-xl font-semibold text-neutral-100">Alerts</h1>
        <form action={runAlertCheckAction} className="ml-auto">
          <button
            type="submit"
            className="min-h-11 rounded-md border border-neutral-800 px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-900"
          >
            Run check now
          </button>
        </form>
      </header>

      <p className="mb-6 text-xs text-neutral-500">
        Checked every ~10 minutes. You get one phone notification when something starts needing you (runner
        offline or idle with work ready, an issue blocked or labeled needs-owner, a failed production smoke
        check, or — quietly — an empty work queue) and one when it clears.
      </p>

      {undelivered > 0 ? (
        <p
          data-testid="alerts-undelivered"
          className="mb-6 rounded-md bg-amber-950 px-3 py-2 text-sm text-amber-300"
          role="status"
        >
          {undelivered} alert{undelivered === 1 ? "" : "s"} not delivered to your phone yet — check
          NTFY_TOPIC_URL.
        </p>
      ) : null}

      <section className="mb-8" data-testid="alerts-firing">
        <h2 className="mb-3 text-sm font-semibold text-neutral-200">Needs attention ({firing.length})</h2>
        {firing.length === 0 ? (
          <p className="text-sm text-neutral-500">All clear.</p>
        ) : (
          <ul className="space-y-2">
            {firing.map((a) => (
              <AlertItem key={a.id} alert={a} />
            ))}
          </ul>
        )}
      </section>

      <section data-testid="alerts-resolved">
        <h2 className="mb-3 text-sm font-semibold text-neutral-400">Recently resolved</h2>
        {resolved.length === 0 ? (
          <p className="text-sm text-neutral-600">Nothing yet.</p>
        ) : (
          <ul className="space-y-2 opacity-70">
            {resolved.map((a) => (
              <AlertItem key={a.id} alert={a} />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

function AlertItem({ alert: a }: { alert: Awaited<ReturnType<typeof listAlerts>>[number] }) {
  const body = (
    <>
      <div className="flex items-baseline gap-2">
        <span className="text-sm text-neutral-100">{a.title}</span>
        {a.status === "firing" && !a.notifiedAt ? (
          <span className="rounded bg-amber-950 px-1.5 py-0.5 text-[10px] text-amber-300">not delivered</span>
        ) : null}
      </div>
      <p className="mt-0.5 text-xs text-neutral-400">{a.body}</p>
      <p className="mt-1 font-mono text-[10px] text-neutral-600">
        {formatTime(a.firedAt)}
        {a.resolvedAt ? ` → resolved ${formatTime(a.resolvedAt)}` : ""}
      </p>
    </>
  );
  return (
    <li data-testid={`alert-${a.kind}`} className="rounded-lg border border-neutral-800">
      {a.path ? (
        <Link href={a.path} className="block px-4 py-3 hover:bg-neutral-900">
          {body}
        </Link>
      ) : (
        <div className="px-4 py-3">{body}</div>
      )}
    </li>
  );
}
