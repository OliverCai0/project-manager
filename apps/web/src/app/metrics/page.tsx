import { computeMetrics, type Metrics } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export const dynamic = "force-dynamic";

const RANGES = [7, 14, 30] as const;

/** Metrics (PM-37): server-rendered, dependency-free SVG charts. */
export default async function MetricsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const raw = (await searchParams).days;
  const days = Number(Array.isArray(raw) ? raw[0] : raw) || 7;
  const m = await computeMetrics(getDb(), { days });

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
      <header className="mb-6 flex flex-wrap items-center gap-3">
        <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-200">
          ← Issues
        </Link>
        <h1 className="text-xl font-semibold text-neutral-100">Metrics</h1>
        <nav className="ml-auto flex gap-1" aria-label="Range">
          {RANGES.map((d) => (
            <Link
              key={d}
              href={`/metrics?days=${d}`}
              aria-current={m.days === d ? "page" : undefined}
              className={`rounded-md border px-2.5 py-1 text-xs ${
                m.days === d ? "border-neutral-500 text-neutral-100" : "border-neutral-800 text-neutral-400"
              }`}
            >
              {d}d
            </Link>
          ))}
        </nav>
      </header>

      <dl className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-5" data-testid="metrics-summary">
        <Stat label="Runs" value={String(m.totals.runs)} />
        <Stat
          label="Success rate"
          value={m.successRate == null ? "—" : `${Math.round(m.successRate * 100)}%`}
        />
        <Stat label="Median run" value={fmtDuration(m.durationMs.median)} />
        <Stat label="p90 run" value={fmtDuration(m.durationMs.p90)} />
        <Stat label="Ready queue" value={String(m.queueDepth)} />
      </dl>

      <section className="mb-10">
        <h2 className="mb-1 text-sm font-semibold text-neutral-200">Runs per day</h2>
        <p className="mb-3 text-xs text-neutral-500">
          <Legend color="#34d399" label="succeeded" /> <Legend color="#f87171" label="failed" />{" "}
          <Legend color="#a3a3a3" label="cancelled" /> <Legend color="#60a5fa" label="in progress" />
          {m.attemptsPerIssue != null ? ` · ${m.attemptsPerIssue.toFixed(1)} attempts per issue` : ""}
        </p>
        <RunsChart perDay={m.perDay} />
      </section>

      <section className="mb-10" data-testid="metrics-models">
        <h2 className="mb-1 text-sm font-semibold text-neutral-200">Tokens by model</h2>
        <p className="mb-3 text-xs text-neutral-500">Cost is notional — runs use the Claude subscription.</p>
        {m.byModel.length === 0 ? (
          <p className="text-sm text-neutral-500">No runs in this range.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-neutral-800">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-neutral-500">
                  <th className="px-3 py-2 font-medium">Model</th>
                  <th className="px-3 py-2 text-right font-medium">Runs</th>
                  <th className="px-3 py-2 text-right font-medium">Input</th>
                  <th className="px-3 py-2 text-right font-medium">Output</th>
                  <th className="px-3 py-2 text-right font-medium">Cache read</th>
                  <th className="px-3 py-2 text-right font-medium">Notional $</th>
                </tr>
              </thead>
              <tbody>
                {m.byModel.map((u) => (
                  <tr key={u.model} className="border-t border-neutral-800 text-neutral-300">
                    <td className="px-3 py-2 font-mono text-xs">{u.model}</td>
                    <td className="px-3 py-2 text-right">{u.runs}</td>
                    <td className="px-3 py-2 text-right">{fmtTokens(u.inputTokens)}</td>
                    <td className="px-3 py-2 text-right">{fmtTokens(u.outputTokens)}</td>
                    <td className="px-3 py-2 text-right">{fmtTokens(u.cacheReadTokens)}</td>
                    <td className="px-3 py-2 text-right">{u.costUsd ? u.costUsd.toFixed(2) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section data-testid="metrics-runners">
        <h2 className="mb-1 text-sm font-semibold text-neutral-200">Runner health (last 24h)</h2>
        <p className="mb-3 text-xs text-neutral-500">Available memory (GB) and 1-minute load average.</p>
        {m.runners.length === 0 ? (
          <p className="text-sm text-neutral-500">No runner samples in the last 24 hours.</p>
        ) : (
          <div className="space-y-6">
            {m.runners.map((r) => (
              <div key={r.name}>
                <h3 className="mb-2 font-mono text-xs text-neutral-300">{r.name}</h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Line
                    label="Available memory (GB)"
                    color="#34d399"
                    values={r.points.map((p) => p.availableGb)}
                  />
                  <Line label="Load (1m)" color="#fbbf24" values={r.points.map((p) => p.load1)} />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-neutral-800 px-3 py-2">
      <dt className="text-xs text-neutral-500">{label}</dt>
      <dd className="text-lg font-semibold text-neutral-100">{value}</dd>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="whitespace-nowrap">
      <span className="mr-1 inline-block h-2 w-2 rounded-sm align-middle" style={{ background: color }} />
      {label}
    </span>
  );
}

function RunsChart({ perDay }: { perDay: Metrics["perDay"] }) {
  const W = 600;
  const H = 140;
  const max = Math.max(1, ...perDay.map((d) => d.succeeded + d.failed + d.cancelled + d.other));
  const bw = W / perDay.length;
  const series: [keyof Omit<Metrics["perDay"][number], "date">, string][] = [
    ["succeeded", "#34d399"],
    ["failed", "#f87171"],
    ["cancelled", "#a3a3a3"],
    ["other", "#60a5fa"],
  ];
  return (
    <svg viewBox={`0 0 ${W} ${H + 18}`} className="w-full" role="img" aria-label="Runs per day">
      {perDay.map((d, i) => {
        let y = H;
        return (
          <g key={d.date}>
            {series.map(([k, color]) => {
              const h = (d[k] / max) * H;
              y -= h;
              return h > 0 ? (
                <rect key={k} x={i * bw + bw * 0.15} y={y} width={bw * 0.7} height={h} fill={color} rx={2}>
                  <title>{`${d.date}: ${d[k]} ${k}`}</title>
                </rect>
              ) : null;
            })}
            {perDay.length <= 14 || i % Math.ceil(perDay.length / 10) === 0 ? (
              <text x={i * bw + bw / 2} y={H + 13} textAnchor="middle" fontSize="9" fill="#737373">
                {d.date.slice(5)}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function Line({ label, color, values }: { label: string; color: string; values: (number | null)[] }) {
  const W = 300;
  const H = 60;
  const nums = values.filter((v): v is number => v != null);
  const max = Math.max(1, ...nums);
  const pts = values
    .map((v, i) => (v == null ? null : `${(i / Math.max(1, values.length - 1)) * W},${H - (v / max) * H}`))
    .filter(Boolean)
    .join(" ");
  const last = nums.at(-1);
  return (
    <figure className="rounded-lg border border-neutral-800 p-3">
      <figcaption className="mb-1 flex text-xs text-neutral-500">
        {label}
        <span className="ml-auto text-neutral-300">{last ?? "—"}</span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-16 w-full"
        preserveAspectRatio="none"
        role="img"
        aria-label={label}
      >
        <polyline
          points={pts}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </figure>
  );
}

function fmtDuration(ms: number | null): string {
  if (ms == null) return "—";
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${min % 60}m`;
}

function fmtTokens(n: number): string {
  if (!n) return "—";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}
