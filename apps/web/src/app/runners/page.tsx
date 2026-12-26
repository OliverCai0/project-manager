import { getPauseState, listRunners } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { setPauseAction } from "@/app/actions/pause";
import { getOwnerLogin } from "@/auth";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

export default async function RunnersPage() {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");

  const db = getDb();
  const [pause, runnerList] = await Promise.all([getPauseState(db), listRunners(db)]);

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-3 sm:mb-8">
        <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-200">
          ← Issues
        </Link>
        <h1 className="text-xl font-semibold text-neutral-100">Runners</h1>
      </header>

      <section className="mb-8 flex flex-wrap items-center gap-4 rounded-lg border border-neutral-800 px-4 py-3">
        <div className="min-w-48 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm text-neutral-300">Claims</span>
            <span
              data-testid="pause-status"
              className={`rounded px-2 py-0.5 text-xs ${
                pause.paused ? "bg-red-950 text-red-300" : "bg-emerald-950 text-emerald-300"
              }`}
            >
              {pause.paused ? "Paused" : "Active"}
            </span>
          </div>
          <p className="mt-1 text-xs text-neutral-500">
            {pause.paused
              ? `${pause.reason ? `Reason: ${pause.reason}` : "No reason given"}${pause.by ? ` — by ${pause.by}` : ""}`
              : "Runners can claim new work. Pausing stops all new claims immediately."}
          </p>
        </div>
        <form action={setPauseAction} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="paused" value={pause.paused ? "false" : "true"} />
          {pause.paused ? null : (
            <input
              name="reason"
              placeholder="Reason (optional)"
              maxLength={500}
              className="min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1 text-xs text-neutral-200 placeholder:text-neutral-600"
            />
          )}
          <button
            type="submit"
            className={`min-h-11 rounded-md border px-2.5 py-1 text-xs sm:min-h-0 ${
              pause.paused
                ? "border-emerald-900 text-emerald-300 hover:bg-emerald-950"
                : "border-red-900 text-red-300 hover:bg-red-950"
            }`}
          >
            {pause.paused ? "Resume claims" : "Pause claims"}
          </button>
        </form>
      </section>

      <div className="overflow-x-auto rounded-lg border border-neutral-800">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-neutral-500">
              <th className="px-4 py-2 font-medium">Runner</th>
              <th className="px-4 py-2 font-medium">Host</th>
              <th className="px-4 py-2 font-medium">Status</th>
              <th className="px-4 py-2 font-medium">Last heartbeat</th>
              <th className="px-4 py-2 font-medium">Current run</th>
            </tr>
          </thead>
          <tbody>
            {runnerList.map((r) => (
              <tr key={r.id} data-testid={`runner-${r.name}`} className="border-t border-neutral-800">
                <td className="px-4 py-2.5 font-mono text-xs text-neutral-200">{r.name}</td>
                <td className="px-4 py-2.5 text-neutral-400">{r.hostname ?? "—"}</td>
                <td className="px-4 py-2.5">
                  <span
                    className={`rounded px-2 py-0.5 text-xs ${
                      r.online ? "bg-emerald-950 text-emerald-300" : "bg-neutral-800 text-neutral-400"
                    }`}
                  >
                    {r.online ? "online" : "offline"}
                  </span>
                </td>
                <td className="px-4 py-2.5 font-mono text-xs text-neutral-500">
                  {formatTime(r.lastHeartbeatAt)}
                </td>
                <td className="px-4 py-2.5">
                  {r.activeRuns.length === 0 ? (
                    <span className="text-neutral-600">—</span>
                  ) : (
                    r.activeRuns.map((run) => (
                      <Link
                        key={run.id}
                        href={`/issues/${run.issueRef}`}
                        className="mr-3 text-neutral-300 hover:text-neutral-100"
                      >
                        <span className="font-mono text-xs">{run.issueRef}</span>
                        <span className="ml-2 text-xs text-neutral-500">
                          {run.status} · {run.issueTitle}
                        </span>
                      </Link>
                    ))
                  )}
                </td>
              </tr>
            ))}
            {runnerList.length === 0 ? (
              <tr className="border-t border-neutral-800">
                <td colSpan={5} className="px-4 py-3 text-neutral-500">
                  No runners have registered yet. Start one and it will appear after its first heartbeat.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </main>
  );
}
