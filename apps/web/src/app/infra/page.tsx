import { listInstances } from "@pm/api";
import { getDb } from "@pm/db";
import {
  AWS_DEFAULT_AUTO_STOP_HOURS,
  AWS_INSTANCE_TYPES,
  AWS_MAX_AUTO_STOP_HOURS,
  awsInstanceType,
  type CloudInstanceState,
} from "@pm/shared";
import Link from "next/link";
import { redirect } from "next/navigation";
import { startInstanceAction, stopInstanceAction, terminateInstanceAction } from "@/app/actions/infra";
import { getOwnerLogin } from "@/auth";
import { awsInfraSetup } from "@/lib/aws-infra";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

const STATE_STYLE: Record<CloudInstanceState, string> = {
  running: "bg-emerald-950 text-emerald-300",
  stopped: "bg-neutral-800 text-neutral-400",
  terminated: "bg-neutral-900 text-neutral-500",
};

const ERROR_MESSAGE: Record<string, string> = {
  not_configured: "AWS is not set up, so nothing was started.",
  invalid: "Pick an instance type and an auto-stop timer between 1 and 24 hours.",
  instance_type_not_allowed: "That instance type is not on the allow-list.",
  timer_required: "An auto-stop timer is required.",
  timer_too_long: `The auto-stop timer may not exceed ${AWS_MAX_AUTO_STOP_HOURS} hours.`,
  spend_cap_exceeded: "That start would push month-to-date spend over the monthly cap.",
  start_failed: "Starting the instance failed. Try again.",
};

const usd = (n: number) => `$${n.toFixed(2)}`;
const usdHr = (n: number) => `$${n.toFixed(4)}/hr`;

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export default async function InfraPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");

  const sp = await searchParams;
  const setup = awsInfraSetup();
  const errorCode = first(sp.error);
  const errorMessage = errorCode ? (ERROR_MESSAGE[errorCode] ?? "Something went wrong.") : null;

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-3 sm:mb-8">
        <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-200">
          ← Issues
        </Link>
        <h1 className="text-xl font-semibold text-neutral-100">Infrastructure</h1>
        {setup.config?.sandbox ? (
          <span
            data-testid="infra-sandbox"
            className="rounded bg-sky-950 px-2 py-0.5 text-xs text-sky-300"
            title="Using an in-memory fake EC2 client — no real AWS resources or spend."
          >
            sandbox
          </span>
        ) : null}
      </header>

      {errorMessage ? (
        <p
          data-testid="infra-error"
          className="mb-6 rounded-lg border border-red-900 bg-red-950/40 px-4 py-3 text-sm text-red-300"
        >
          {errorMessage}
        </p>
      ) : null}

      {!setup.configured || !setup.config ? (
        <section
          data-testid="infra-not-configured"
          className="rounded-lg border border-neutral-800 px-4 py-6 text-neutral-400"
        >
          <p className="text-neutral-200">AWS not set up</p>
          <p className="mt-2 text-sm text-neutral-500">
            Cloud runners are disabled until the owner deploys the PM-59 CloudFormation stack and sets{" "}
            <code className="text-neutral-400">PM_AWS_ROLE_ARN</code> and{" "}
            <code className="text-neutral-400">PM_AWS_REGION</code>. No instances can be started, and there is
            no spend.
          </p>
        </section>
      ) : (
        await ConfiguredView({ db: getDb(), config: setup.config, sp })
      )}
    </main>
  );
}

async function ConfiguredView({
  db,
  config,
  sp,
}: {
  db: ReturnType<typeof getDb>;
  config: NonNullable<ReturnType<typeof awsInfraSetup>["config"]>;
  sp: Record<string, string | string[] | undefined>;
}) {
  const status = await listInstances(db, config);
  const running = status.instances.filter((i) => i.state === "running");
  const history = status.instances.filter((i) => i.state !== "running");

  // Two-step start: a GET "Review start" form reloads the page with ?confirm* params, and this
  // panel shows the hourly cost before the explicit "Confirm start" POST actually launches.
  const confirmType = first(sp.confirmType);
  const confirmHoursRaw = first(sp.confirmHours);
  const confirmName = first(sp.confirmName);
  const confirmHours = Number(confirmHoursRaw);
  const pendingType = confirmType ? awsInstanceType(confirmType) : undefined;
  const pendingValid =
    !!pendingType &&
    Number.isFinite(confirmHours) &&
    confirmHours > 0 &&
    confirmHours <= AWS_MAX_AUTO_STOP_HOURS;

  const capUsed = config.capUsd > 0 ? Math.min(100, (status.mtdSpendUsd / config.capUsd) * 100) : 0;

  return (
    <>
      {/* Spend: month-to-date vs cap */}
      <section className="mb-6 rounded-lg border border-neutral-800 px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="text-sm text-neutral-300">Spend this month</span>
          <span data-testid="infra-mtd-spend" className="font-mono text-sm text-neutral-100">
            {usd(status.mtdSpendUsd)}
          </span>
          <span className="text-sm text-neutral-500">
            of <span data-testid="infra-cap">{usd(config.capUsd)}</span> cap
          </span>
        </div>
        <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-neutral-800">
          <div
            className={`h-full ${capUsed >= 100 ? "bg-red-500" : capUsed >= 80 ? "bg-amber-500" : "bg-emerald-500"}`}
            style={{ width: `${capUsed}%` }}
          />
        </div>
        <p className="mt-2 text-xs text-neutral-500">
          A start is refused when month-to-date spend plus the new instance's projected cost (its full timer
          at its hourly price) would exceed the cap.
        </p>
      </section>

      {/* Start / confirm */}
      {pendingValid && pendingType ? (
        <section
          data-testid="infra-confirm"
          className="mb-6 rounded-lg border border-amber-900 bg-amber-950/30 px-4 py-4"
        >
          <p className="text-sm text-neutral-200">
            Start a <span className="font-mono">{pendingType.type}</span> runner
            {confirmName ? (
              <>
                {" "}
                named <span className="font-mono">{confirmName}</span>
              </>
            ) : null}
            , auto-stopping after <span className="font-semibold">{confirmHours}h</span>.
          </p>
          <p className="mt-2 text-sm text-neutral-300">
            Hourly cost:{" "}
            <span data-testid="infra-confirm-hourly" className="font-mono text-neutral-100">
              {usdHr(pendingType.usdPerHour)}
            </span>{" "}
            — up to{" "}
            <span data-testid="infra-confirm-projected" className="font-mono text-neutral-100">
              {usd(pendingType.usdPerHour * confirmHours)}
            </span>{" "}
            over the full {confirmHours}h timer.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <form action={startInstanceAction}>
              <input type="hidden" name="instanceType" value={pendingType.type} />
              <input type="hidden" name="autoStopHours" value={confirmHours} />
              {confirmName ? <input type="hidden" name="name" value={confirmName} /> : null}
              <button
                type="submit"
                data-testid="infra-confirm-start"
                className="min-h-11 rounded-md border border-emerald-900 px-3 py-1 text-xs text-emerald-300 hover:bg-emerald-950 sm:min-h-0"
              >
                Confirm start — {usdHr(pendingType.usdPerHour)}
              </button>
            </form>
            <Link
              href="/infra"
              className="min-h-11 rounded-md border border-neutral-800 px-3 py-1 text-xs text-neutral-300 hover:bg-neutral-900 sm:flex sm:min-h-0 sm:items-center"
            >
              Cancel
            </Link>
          </div>
        </section>
      ) : (
        <section className="mb-6 rounded-lg border border-neutral-800 px-4 py-4">
          <h2 className="mb-3 text-sm font-medium text-neutral-200">Start a runner</h2>
          <form
            method="get"
            action="/infra"
            data-testid="infra-start-form"
            className="flex flex-wrap items-end gap-3"
          >
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Instance type
              <select
                name="confirmType"
                data-testid="infra-instance-type"
                defaultValue={AWS_INSTANCE_TYPES[0]?.type}
                className="min-h-11 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1 text-sm text-neutral-200 sm:min-h-0"
              >
                {AWS_INSTANCE_TYPES.map((t) => (
                  <option key={t.type} value={t.type}>
                    {t.type} — {usdHr(t.usdPerHour)} · {t.vcpus} vCPU / {t.memoryGiB} GiB
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Auto-stop after (hours)
              <input
                type="number"
                name="confirmHours"
                data-testid="infra-timer-hours"
                min={1}
                max={AWS_MAX_AUTO_STOP_HOURS}
                step={1}
                defaultValue={AWS_DEFAULT_AUTO_STOP_HOURS}
                required
                className="min-h-11 w-28 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1 text-sm text-neutral-200 sm:min-h-0"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-400">
              Name (optional)
              <input
                type="text"
                name="confirmName"
                data-testid="infra-name"
                maxLength={63}
                placeholder="pm-runner-…"
                className="min-h-11 w-48 rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1 text-sm text-neutral-200 placeholder:text-neutral-600 sm:min-h-0"
              />
            </label>
            <button
              type="submit"
              data-testid="infra-review-start"
              className="min-h-11 rounded-md border border-neutral-700 px-3 py-1 text-xs text-neutral-200 hover:bg-neutral-900 sm:min-h-0"
            >
              Review start
            </button>
          </form>
          <p className="mt-2 text-xs text-neutral-500">
            The auto-stop timer is mandatory (max {AWS_MAX_AUTO_STOP_HOURS}h). Every start needs an explicit
            confirmation showing the hourly cost.
          </p>
        </section>
      )}

      {/* Running instances */}
      <section className="mb-6">
        <h2 className="mb-3 text-sm font-medium text-neutral-200">Running instances ({running.length})</h2>
        <div data-testid="infra-running" className="space-y-3">
          {running.map((inst) => (
            <section
              key={inst.id}
              data-testid={`infra-instance-${inst.instanceId}`}
              className="rounded-lg border border-neutral-800 px-4 py-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm text-neutral-200">{inst.instanceType}</span>
                <span className={`rounded px-2 py-0.5 text-xs ${STATE_STYLE[inst.state]}`}>{inst.state}</span>
                {inst.name ? <span className="text-xs text-neutral-500">{inst.name}</span> : null}
                <span className="font-mono text-xs text-neutral-600">{inst.instanceId}</span>
                <span className="ml-auto font-mono text-xs text-neutral-500">{usdHr(inst.usdPerHour)}</span>
              </div>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-400">
                <span data-testid="infra-instance-elapsed">
                  elapsed {formatDuration(inst.elapsedSeconds)}
                </span>
                <span data-testid="infra-instance-spend">est. {usd(inst.estSpendUsd)}</span>
                <span>auto-stops {formatTime(inst.autoStopAt)}</span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <form action={stopInstanceAction.bind(null, inst.instanceId)}>
                  <button
                    type="submit"
                    data-testid="infra-stop"
                    className="min-h-11 rounded-md border border-amber-900 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-950 sm:min-h-0"
                  >
                    Stop
                  </button>
                </form>
                <form action={terminateInstanceAction.bind(null, inst.instanceId)}>
                  <button
                    type="submit"
                    data-testid="infra-terminate"
                    className="min-h-11 rounded-md border border-red-900 px-2.5 py-1 text-xs text-red-300 hover:bg-red-950 sm:min-h-0"
                  >
                    Terminate
                  </button>
                </form>
              </div>
            </section>
          ))}
          {running.length === 0 ? (
            <p className="rounded-lg border border-neutral-800 px-4 py-3 text-sm text-neutral-500">
              No running instances.
            </p>
          ) : null}
        </div>
      </section>

      {/* History */}
      {history.length ? (
        <details>
          <summary className="cursor-pointer text-xs text-neutral-500 hover:text-neutral-300">
            Stopped / terminated ({history.length})
          </summary>
          <ul className="mt-2 space-y-1 text-xs text-neutral-500">
            {history.slice(0, 50).map((inst) => (
              <li key={inst.id} data-testid={`infra-instance-${inst.instanceId}`} className="font-mono">
                <span className={`rounded px-1.5 py-0.5 ${STATE_STYLE[inst.state]}`}>{inst.state}</span>{" "}
                {inst.instanceType} · {inst.instanceId} · ran {formatDuration(inst.elapsedSeconds)} · est.{" "}
                {usd(inst.estSpendUsd)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}
