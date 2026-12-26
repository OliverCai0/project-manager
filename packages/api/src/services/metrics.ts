/**
 * Metrics (PM-37): run throughput, success rate, durations, attempts, queue depth, token usage by
 * model, and runner health. Computed in memory from the window's rows — volumes are small (tens of
 * runs a day), so this stays simple and exact. Cost is notional: runs use the Claude subscription.
 */
import { apps, type Db, runnerSamples, runners, runs } from "@pm/db";
import { and, asc, gte } from "drizzle-orm";
import { listReadyIssues } from "./issues";

const DAY_MS = 24 * 60 * 60_000;
/** Runner health charts: last 24h, bucketed to at most this many points per runner. */
const HEALTH_POINTS = 96;

export interface DayRuns {
  date: string; // YYYY-MM-DD (UTC)
  succeeded: number;
  failed: number;
  cancelled: number;
  other: number;
}

export interface ModelUsage {
  model: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Notional (subscription) — informational only. */
  costUsd: number;
}

export interface HealthPoint {
  at: string; // ISO bucket start
  availableGb: number | null;
  swapGb: number | null;
  load1: number | null;
}

export interface Metrics {
  days: number;
  since: string;
  totals: { runs: number; succeeded: number; failed: number; cancelled: number };
  /** succeeded / (succeeded + failed); cancelled (mostly infra) is excluded. Null with no finished runs. */
  successRate: number | null;
  durationMs: { median: number | null; p90: number | null };
  /** Mean of the highest attempt number reached per issue that had runs in the window. */
  attemptsPerIssue: number | null;
  queueDepth: number;
  perDay: DayRuns[];
  byModel: ModelUsage[];
  runners: { name: string; points: HealthPoint[] }[];
}

/** Nearest-rank percentile of a sorted array. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const utcDate = (d: Date) => d.toISOString().slice(0, 10);

export async function computeMetrics(db: Db, opts: { days?: number; now?: Date } = {}): Promise<Metrics> {
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 7), 1), 90);
  const now = opts.now ?? new Date();
  // Window starts at UTC midnight `days - 1` days ago, so each day bucket is complete.
  const start = new Date(`${utcDate(new Date(now.getTime() - (days - 1) * DAY_MS))}T00:00:00.000Z`);

  const rows = await db.select().from(runs).where(gte(runs.createdAt, start));

  const perDayMap = new Map<string, DayRuns>();
  for (let i = 0; i < days; i++) {
    const date = utcDate(new Date(start.getTime() + i * DAY_MS));
    perDayMap.set(date, { date, succeeded: 0, failed: 0, cancelled: 0, other: 0 });
  }
  const totals = { runs: rows.length, succeeded: 0, failed: 0, cancelled: 0 };
  const durations: number[] = [];
  const maxAttempt = new Map<string, number>();
  const models = new Map<string, ModelUsage>();

  for (const r of rows) {
    const day = perDayMap.get(utcDate(r.createdAt));
    const bucket =
      r.status === "succeeded" || r.status === "failed" || r.status === "cancelled" ? r.status : "other";
    if (day) day[bucket]++;
    if (bucket !== "other") totals[bucket]++;

    if ((r.status === "succeeded" || r.status === "failed") && r.startedAt && r.finishedAt) {
      durations.push(r.finishedAt.getTime() - r.startedAt.getTime());
    }
    maxAttempt.set(r.issueId, Math.max(maxAttempt.get(r.issueId) ?? 0, r.attempt));

    // Usage is keyed by model (PM-66). Older rows used a flat shape ({ model, inputTokens, … }).
    const raw = (r.usage ?? {}) as Record<string, unknown>;
    const isFlat = ["inputTokens", "outputTokens", "costUsd", "model"].some((k) => k in raw);
    const entries: [string, Record<string, unknown>][] = isFlat
      ? [[(typeof raw.model === "string" && raw.model) || r.model || "unknown", raw]]
      : Object.entries(raw).filter(
          (e): e is [string, Record<string, unknown>] => !!e[1] && typeof e[1] === "object",
        );
    // A run with no usage still counts as a run of its model.
    if (!entries.length) entries.push([r.model || "unknown", {}]);
    for (const [model, u] of entries) {
      const m = models.get(model) ?? {
        model,
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      };
      m.runs++;
      m.inputTokens += num(u.inputTokens);
      m.outputTokens += num(u.outputTokens);
      m.cacheReadTokens += num(u.cacheReadTokens);
      m.cacheWriteTokens += num(u.cacheWriteTokens);
      m.costUsd += num(u.costUsd);
      models.set(model, m);
    }
  }

  durations.sort((a, b) => a - b);
  const finished = totals.succeeded + totals.failed;
  const attempts = [...maxAttempt.values()];

  let queueDepth = 0;
  for (const a of await db.select({ key: apps.key }).from(apps)) {
    queueDepth += (await listReadyIssues(db, a.key, { limit: 200 })).length;
  }

  // Runner health: last 24h, bucketed (average per bucket).
  const healthStart = new Date(now.getTime() - DAY_MS);
  const bucketMs = DAY_MS / HEALTH_POINTS;
  const samples = await db
    .select()
    .from(runnerSamples)
    .where(and(gte(runnerSamples.createdAt, healthStart)))
    .orderBy(asc(runnerSamples.createdAt));
  const names = new Map(
    (await db.select({ id: runners.id, name: runners.name }).from(runners)).map((r) => [r.id, r.name]),
  );
  const perRunner = new Map<string, Map<number, { mem: number[]; swap: number[]; load: number[] }>>();
  for (const s of samples) {
    const b = Math.floor((s.createdAt.getTime() - healthStart.getTime()) / bucketMs);
    const byBucket = perRunner.get(s.runnerId) ?? new Map();
    const acc = byBucket.get(b) ?? { mem: [], swap: [], load: [] };
    if (s.availableMemoryBytes != null) acc.mem.push(s.availableMemoryBytes);
    if (s.swapUsedBytes != null) acc.swap.push(s.swapUsedBytes);
    if (s.loadAvg1 != null) acc.load.push(s.loadAvg1);
    byBucket.set(b, acc);
    perRunner.set(s.runnerId, byBucket);
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const gb = (v: number | null) => (v == null ? null : Math.round((v / 1e9) * 10) / 10);
  const runnerHealth = [...perRunner.entries()].map(([id, byBucket]) => ({
    name: names.get(id) ?? id,
    points: [...byBucket.entries()]
      .sort(([a], [b]) => a - b)
      .map(([b, acc]) => ({
        at: new Date(healthStart.getTime() + b * bucketMs).toISOString(),
        availableGb: gb(avg(acc.mem)),
        swapGb: gb(avg(acc.swap)),
        load1: (() => {
          const l = avg(acc.load);
          return l == null ? null : Math.round(l * 100) / 100;
        })(),
      })),
  }));

  return {
    days,
    since: start.toISOString(),
    totals,
    successRate: finished ? totals.succeeded / finished : null,
    durationMs: { median: percentile(durations, 50), p90: percentile(durations, 90) },
    attemptsPerIssue: attempts.length ? attempts.reduce((a, b) => a + b, 0) / attempts.length : null,
    queueDepth,
    perDay: [...perDayMap.values()],
    byModel: [...models.values()].sort((a, b) => b.runs - a.runs),
    runners: runnerHealth.sort((a, b) => a.name.localeCompare(b.name)),
  };
}
