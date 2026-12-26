import { getPauseState, listRunnerEvents, listRunners } from "@pm/api";
import { getDb } from "@pm/db";
import type { RunnerStatus } from "@pm/shared";
import Link from "next/link";
import { redirect } from "next/navigation";
import { setPauseAction } from "@/app/actions/pause";
import { issueRunnerCommandAction } from "@/app/actions/runners";
import { getOwnerLogin } from "@/auth";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

const STATUS_STYLE: Record<RunnerStatus, string> = {
  online: "bg-emerald-950 text-emerald-300",
  stale: "bg-amber-950 text-amber-300",
  offline: "bg-neutral-800 text-neutral-400",
};

function CommandButton({
  runnerName,
  command,
  label,
  pending,
  className,
}: {
  runnerName: string;
  command: string;
  label: string;
  pending: boolean;
  className?: string;
}) {
  return (
    <form action={issueRunnerCommandAction.bind(null, runnerName)}>
      <input type="hidden" name="command" value={command} />
      <button
        type="submit"
        disabled={pending}
        className={`min-h-11 rounded-md border px-2.5 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0 ${
          className ?? "border-neutral-800 text-neutral-300 hover:bg-neutral-900"
        }`}
      >
        {pending ? `${label}…` : label}
      </button>
    </form>
  );
}

export default async function RunnersPage() {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");

  const db = getDb();
  const [pause, runnerList] = await Promise.all([getPauseState(db), listRunners(db)]);
  const eventsByRunner = await Promise.all(runnerList.map((r) => listRunnerEvents(db, r.name)));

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

      <div className="space-y-4">
        {runnerList.map((r, i) => {
          const pendingCommand = r.pendingCommand as string | null;
          return (
            <section
              key={r.id}
              data-testid={`runner-${r.name}`}
              className="rounded-lg border border-neutral-800 px-4 py-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm text-neutral-200">{r.name}</span>
                <span
                  data-testid="runner-status"
                  className={`rounded px-2 py-0.5 text-xs ${STATUS_STYLE[r.status]}`}
                >
                  {r.status}
                </span>
                {r.draining ? (
                  <span
                    data-testid="runner-draining"
                    className="rounded bg-amber-950 px-2 py-0.5 text-xs text-amber-300"
                  >
                    draining
                  </span>
                ) : null}
                <span className="text-xs text-neutral-500">{r.hostname ?? "—"}</span>
                {r.version ? <span className="font-mono text-xs text-neutral-600">v{r.version}</span> : null}
                <span className="ml-auto font-mono text-xs text-neutral-500">
                  {formatTime(r.lastHeartbeatAt)}
                </span>
              </div>

              <div className="mt-2 text-xs text-neutral-400">
                {r.activeRuns.length === 0 ? (
                  <span className="text-neutral-600">No active run</span>
                ) : (
                  r.activeRuns.map((run) => (
                    <Link
                      key={run.id}
                      href={`/issues/${run.issueRef}`}
                      className="mr-3 hover:text-neutral-100"
                    >
                      <span className="font-mono text-xs text-neutral-300">{run.issueRef}</span>
                      <span className="ml-2 text-xs text-neutral-500">
                        {run.status} · {run.issueTitle}
                      </span>
                    </Link>
                  ))
                )}
              </div>

              {r.lastPreflightProblem ? (
                <p data-testid="runner-why-not-claiming" className="mt-2 text-xs text-amber-400">
                  Not claiming: {r.lastPreflightProblem}
                </p>
              ) : null}

              {pendingCommand ? (
                <p data-testid="runner-pending-command" className="mt-2 text-xs text-sky-400">
                  {pendingCommand} requested{r.pendingCommandBy ? ` by ${r.pendingCommandBy}` : ""} — awaiting
                  the runner's next heartbeat
                </p>
              ) : r.lastCommand ? (
                <p data-testid="runner-last-command" className="mt-2 text-xs text-neutral-600">
                  {r.lastCommand} done{r.lastCommandAt ? ` · ${formatTime(r.lastCommandAt)}` : ""}
                </p>
              ) : null}

              <div className="mt-3 flex flex-wrap gap-2">
                {r.draining ? (
                  <CommandButton
                    runnerName={r.name}
                    command="resume"
                    label="Resume"
                    pending={pendingCommand === "resume"}
                    className="border-emerald-900 text-emerald-300 hover:bg-emerald-950"
                  />
                ) : (
                  <CommandButton
                    runnerName={r.name}
                    command="drain"
                    label="Drain"
                    pending={pendingCommand === "drain"}
                    className="border-amber-900 text-amber-300 hover:bg-amber-950"
                  />
                )}
                <CommandButton
                  runnerName={r.name}
                  command="restart"
                  label="Restart"
                  pending={pendingCommand === "restart"}
                />
                <CommandButton
                  runnerName={r.name}
                  command="update_now"
                  label="Update now"
                  pending={pendingCommand === "update_now"}
                />
              </div>

              {eventsByRunner[i]?.length ? (
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs text-neutral-500 hover:text-neutral-300">
                    Recent events ({eventsByRunner[i]?.length})
                  </summary>
                  <ul data-testid="runner-events" className="mt-2 space-y-1 text-xs text-neutral-500">
                    {eventsByRunner[i]?.map((e) => (
                      <li key={e.id} className="font-mono">
                        <span className="text-neutral-600">{formatTime(e.createdAt)}</span>{" "}
                        <span className="text-neutral-400">[{e.type}]</span> {e.message}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </section>
          );
        })}
        {runnerList.length === 0 ? (
          <p className="rounded-lg border border-neutral-800 px-4 py-3 text-neutral-500">
            No runners have registered yet. Start one and it will appear after its first heartbeat.
          </p>
        ) : null}
      </div>
    </main>
  );
}
