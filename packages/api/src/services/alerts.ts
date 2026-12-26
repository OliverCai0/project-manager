/**
 * Owner alerts (PM-55): evaluate conditions that need the owner's attention and notify their phone.
 *
 * A dead runner can't report itself and Vercel Hobby cron is daily-only, so an external scheduler
 * (a GitHub Actions workflow) calls `POST /api/v1/alerts/check` every ~10 minutes. Each check:
 *  1. computes the set of currently-true conditions,
 *  2. opens (and notifies) an alert for each condition that isn't already firing,
 *  3. resolves (and notifies) firing alerts whose condition has cleared.
 * The partial unique index on `alerts.key WHERE status = 'firing'` makes this safe to run
 * concurrently: a condition notifies exactly once per episode.
 */
import { alerts, apps, type Db, issues, runEvents, runnerEvents, runners, runs } from "@pm/db";
import { and, arrayContains, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { listReadyIssues } from "./issues";
import { getPauseState } from "./runs";

/** A runner with no heartbeat for this long is reported offline. */
export const RUNNER_OFFLINE_AFTER_MS = 10 * 60_000;
/** Runners not seen for this long are considered retired and never alerted on. */
export const RUNNER_RETIRED_AFTER_MS = 7 * 24 * 60 * 60_000;
/** An online, idle, unpaused runner that hasn't claimed anything for this long while work is ready. */
export const RUNNER_IDLE_ALERT_MS = 60 * 60_000;
/** Issues in these states with the `needs-owner` label alert the owner. */
const ACTIVE_STATES = ["todo", "in_progress", "in_review", "blocked"] as const;
export const NEEDS_OWNER_LABEL = "needs-owner";
/** Online, idle runner with nothing ready for this long → one low-priority "add work" notice (PM-64). */
export const QUEUE_EMPTY_ALERT_MS = 2 * 60 * 60_000;
/** Only smoke results this recent count (older failures are history, not an ongoing incident). */
const SMOKE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Only preview-provisioning failures this recent count as an ongoing incident (PM-68). */
const PREVIEW_PROVISIONING_LOOKBACK_MS = 24 * 60 * 60_000;
/** Substring Vercel uses for the free-tier Neon branch cap exhaustion; must match
 *  apps/runner/src/preview-sweep.ts's PROVISIONING_FAILED_MARKER (duplicated — @pm/api doesn't
 *  depend on the runner). */
const PROVISIONING_FAILED_MARKER = "Resource provisioning failed";
/** Kinds delivered at low priority (informational, no sound) — see ntfyNotifier. */
export const LOW_PRIORITY_KINDS = new Set(["queue_empty"]);

export interface AlertCondition {
  key: string;
  kind:
    | "runner_offline"
    | "runner_idle"
    | "issue_blocked"
    | "needs_owner"
    | "queue_empty"
    | "prod_smoke_failed"
    | "preview_provisioning_failed";
  title: string;
  body: string;
  path?: string;
}

export const PREVIEW_PROVISIONING_FAILED_KEY = "preview-provisioning-failed";

export interface AlertMessage {
  title: string;
  body: string;
  /** Absolute URL to open when the notification is tapped. */
  url?: string;
  resolved: boolean;
  /** Informational: delivered quietly (PM-64). */
  low?: boolean;
}

/** Delivers a notification. Throwing (or rejecting) marks delivery as failed; it's retried next check. */
export type Notifier = (msg: AlertMessage) => Promise<void>;

export interface AlertDto {
  id: string;
  key: string;
  kind: string;
  title: string;
  body: string;
  path: string | null;
  status: "firing" | "resolved";
  firedAt: Date;
  resolvedAt: Date | null;
  notifiedAt: Date | null;
}

const ago = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 120 ? `${min} min` : `${Math.round(min / 60)} h`;
};

/** Computes every condition that is currently true. Pure read; no side effects. */
export async function evaluateAlertConditions(db: Db, now = new Date()): Promise<AlertCondition[]> {
  const out: AlertCondition[] = [];
  const t = now.getTime();

  // Runners: offline, or online but idle for a long time while work is ready.
  const runnerRows = await db.select().from(runners);
  const pause = await getPauseState(db);
  let readyCount: number | null = null;
  const countReady = async () => {
    if (readyCount !== null) return readyCount;
    const appRows = await db.select({ key: apps.key }).from(apps);
    let n = 0;
    for (const a of appRows) n += (await listReadyIssues(db, a.key, { limit: 1 })).length;
    readyCount = n;
    return n;
  };
  let anyIdleOnline = false;
  for (const r of runnerRows) {
    const since = t - r.lastHeartbeatAt.getTime();
    if (since >= RUNNER_RETIRED_AFTER_MS) continue;
    if (since >= RUNNER_OFFLINE_AFTER_MS) {
      out.push({
        key: `runner-offline:${r.name}`,
        kind: "runner_offline",
        title: `Runner ${r.name} is offline`,
        body: `No heartbeat for ${ago(since)}. The Mac may be asleep, off the network, or the daemon crashed.`,
        path: "/runners",
      });
      continue;
    }
    if (pause.paused) continue;
    const [active] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.runnerId, r.id), inArray(runs.status, ["claimed", "running"])))
      .limit(1);
    if (active) continue;
    const [last] = await db
      .select({ at: runs.createdAt })
      .from(runs)
      .where(eq(runs.runnerId, r.id))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    // Never-claimed runners are measured from registration.
    const idleSince = (last?.at ?? r.createdAt).getTime();
    if (t - idleSince >= QUEUE_EMPTY_ALERT_MS) anyIdleOnline = true;
    if (t - idleSince >= RUNNER_IDLE_ALERT_MS && (await countReady()) > 0) {
      out.push({
        key: `runner-idle:${r.name}`,
        kind: "runner_idle",
        title: `Runner ${r.name} isn't picking up work`,
        body: `Online but no run claimed for ${ago(t - idleSince)} while issues are ready. Check the runner log for the reason (Claude login, low memory, open-PR cap, backoff).`,
        path: "/runners",
      });
    }
  }

  // Queue empty (PM-64): a runner has been online, unpaused and idle for 2h+ with nothing ready.
  if (anyIdleOnline && (await countReady()) === 0) {
    out.push({
      key: "queue-empty",
      kind: "queue_empty",
      title: "Work queue is empty",
      body: "The runner is idle with no ready issues. Move something to todo (or ask the chat to) to keep it busy.",
      path: "/",
    });
  }

  // Production smoke (PM-64): the latest post-merge smoke result recorded by any runner failed
  // (the runner then opens an automatic revert PR). Clears when a later smoke check passes.
  const [smoke] = await db
    .select({ message: runEvents.message, data: runEvents.data, at: runEvents.createdAt })
    .from(runEvents)
    .where(
      and(
        sql`${runEvents.message} like 'production smoke %'`,
        sql`${runEvents.createdAt} > ${new Date(t - SMOKE_LOOKBACK_MS)}`,
      ),
    )
    .orderBy(desc(runEvents.createdAt), desc(runEvents.id))
    .limit(1);
  if (smoke && /production smoke FAILED/.test(smoke.message)) {
    const d = (smoke.data ?? {}) as { prUrl?: unknown; problem?: unknown };
    const pr = typeof d.prUrl === "string" ? d.prUrl : "a recent merge";
    const problem = typeof d.problem === "string" ? ` (${d.problem.slice(0, 200)})` : "";
    out.push({
      key: "prod-smoke-failed",
      kind: "prod_smoke_failed",
      title: "Production smoke check failed",
      body: `After merging ${pr}${problem}. The runner opened an automatic revert PR — check that it merges.`,
      path: "/runs",
    });
  }

  // Preview provisioning failures (PM-68): the preview sweep reports every "Resource provisioning
  // failed" deployment (the free-tier Neon branch cap symptom) as a runner event; the latest one
  // within the lookback window firing means the condition is still live. Clears once a more
  // recent runner event isn't one of these (the sweep's own fix, or the owner's manual cleanup).
  const [provisioningFailure] = await db
    .select({ message: runnerEvents.message, at: runnerEvents.createdAt })
    .from(runnerEvents)
    .where(
      and(
        eq(runnerEvents.type, "preview"),
        sql`${runnerEvents.createdAt} > ${new Date(t - PREVIEW_PROVISIONING_LOOKBACK_MS)}`,
      ),
    )
    .orderBy(desc(runnerEvents.createdAt), desc(runnerEvents.id))
    .limit(1);
  if (provisioningFailure?.message.includes(PROVISIONING_FAILED_MARKER)) {
    out.push({
      key: PREVIEW_PROVISIONING_FAILED_KEY,
      kind: "preview_provisioning_failed",
      title: "Preview deployment hit the Neon branch limit",
      body: provisioningFailure.message,
      path: "/runners",
    });
  }

  // Issues that need the owner: blocked, or labeled needs-owner.
  const issueRows = await db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      state: issues.state,
      labels: issues.labels,
      appKey: apps.key,
    })
    .from(issues)
    .innerJoin(apps, eq(apps.id, issues.appId))
    .where(
      or(
        eq(issues.state, "blocked"),
        and(inArray(issues.state, [...ACTIVE_STATES]), arrayContains(issues.labels, [NEEDS_OWNER_LABEL])),
      ),
    );
  for (const i of issueRows) {
    const ref = `${i.appKey}-${i.number}`;
    if (i.state === "blocked") {
      out.push({
        key: `issue-blocked:${i.id}`,
        kind: "issue_blocked",
        title: `${ref} is blocked`,
        body: i.title,
        path: `/issues/${ref}`,
      });
    } else {
      out.push({
        key: `needs-owner:${i.id}`,
        kind: "needs_owner",
        title: `${ref} needs you`,
        body: i.title,
        path: `/issues/${ref}`,
      });
    }
  }
  return out;
}

export interface CheckAlertsResult {
  fired: string[];
  resolved: string[];
  firing: number;
  deliveryFailures: number;
}

/** Runs one alert check: open + notify new conditions, retry failed deliveries, resolve cleared ones. */
export async function checkAlerts(
  db: Db,
  opts: { notify: Notifier; baseUrl?: string; now?: Date },
): Promise<CheckAlertsResult> {
  const now = opts.now ?? new Date();
  const conditions = await evaluateAlertConditions(db, now);
  const byKey = new Map(conditions.map((c) => [c.key, c]));
  const url = (path?: string | null) =>
    path && opts.baseUrl ? new URL(path, opts.baseUrl).toString() : undefined;
  const result: CheckAlertsResult = { fired: [], resolved: [], firing: 0, deliveryFailures: 0 };

  const deliver = async (row: { id: string }, msg: AlertMessage) => {
    try {
      await opts.notify(msg);
      await db.update(alerts).set({ notifiedAt: now }).where(eq(alerts.id, row.id));
      return true;
    } catch {
      result.deliveryFailures++;
      return false;
    }
  };

  const firing = await db.select().from(alerts).where(eq(alerts.status, "firing"));
  const firingKeys = new Set(firing.map((a) => a.key));

  // New conditions → open an alert. The partial unique index makes concurrent checks insert once.
  for (const c of conditions) {
    if (firingKeys.has(c.key)) continue;
    const [row] = await db
      .insert(alerts)
      .values({ key: c.key, kind: c.kind, title: c.title, body: c.body, path: c.path ?? null, firedAt: now })
      .onConflictDoNothing()
      .returning({ id: alerts.id });
    if (!row) continue; // another check got there first
    result.fired.push(c.key);
    await deliver(row, {
      title: c.title,
      body: c.body,
      url: url(c.path),
      resolved: false,
      low: LOW_PRIORITY_KINDS.has(c.kind),
    });
  }

  for (const a of firing) {
    if (byKey.has(a.key)) {
      // Still true: retry a failed delivery.
      if (!a.notifiedAt)
        await deliver(a, {
          title: a.title,
          body: a.body,
          url: url(a.path),
          resolved: false,
          low: LOW_PRIORITY_KINDS.has(a.kind),
        });
      continue;
    }
    // Cleared → resolve exactly once (conditional update), then send a best-effort resolved notice.
    const [row] = await db
      .update(alerts)
      .set({ status: "resolved", resolvedAt: now })
      .where(and(eq(alerts.id, a.id), eq(alerts.status, "firing")))
      .returning({ id: alerts.id });
    if (!row) continue;
    result.resolved.push(a.key);
    // Only announce resolution of alerts the owner was actually told about.
    if (a.notifiedAt) {
      await opts
        .notify({
          title: `Resolved: ${a.title}`,
          body: a.body,
          url: url(a.path),
          resolved: true,
          low: LOW_PRIORITY_KINDS.has(a.kind),
        })
        .catch(() => {
          result.deliveryFailures++;
        });
    }
  }

  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(alerts)
    .where(eq(alerts.status, "firing"));
  result.firing = count?.n ?? 0;
  return result;
}

export async function listAlerts(db: Db, opts: { limit?: number } = {}): Promise<AlertDto[]> {
  return db
    .select()
    .from(alerts)
    .orderBy(sql`${alerts.status} = 'firing' desc`, desc(alerts.firedAt))
    .limit(Math.min(opts.limit ?? 100, 500));
}

/** Count of firing alerts whose delivery hasn't succeeded (shown in the UI as a warning). */
export async function countUndelivered(db: Db): Promise<number> {
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(alerts)
    .where(and(eq(alerts.status, "firing"), isNull(alerts.notifiedAt)));
  return count?.n ?? 0;
}

/**
 * ntfy notifier (https://ntfy.sh). `topicUrl` is e.g. "https://ntfy.sh/<long-random-topic>"; the
 * topic name is the secret, so it lives only in deployment env, never in the repo. Uses ntfy's JSON
 * publish API so titles may contain any characters.
 */
export function ntfyNotifier(topicUrl: string, fetchImpl: typeof fetch = fetch): Notifier {
  const u = new URL(topicUrl);
  const topic = u.pathname.replace(/^\/+|\/+$/g, "");
  if (!topic) throw new Error("NTFY_TOPIC_URL must include a topic path");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (u.username || u.password) {
    headers.authorization = `Basic ${btoa(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`)}`;
  }
  return async (msg) => {
    const res = await fetchImpl(`${u.origin}/`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        topic,
        title: msg.title,
        message: msg.body,
        click: msg.url,
        tags: [msg.resolved ? "white_check_mark" : "warning"],
        priority: msg.low || msg.resolved ? 2 : 4,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy responded ${res.status}`);
  };
}

/** ntfy when NTFY_TOPIC_URL is set; otherwise a notifier that always fails (alerts stay "undelivered"). */
export function notifierFromEnv(env: Record<string, string | undefined> = process.env): Notifier {
  if (env.NTFY_TOPIC_URL) return ntfyNotifier(env.NTFY_TOPIC_URL);
  return async () => {
    throw new Error("no notifier configured (set NTFY_TOPIC_URL)");
  };
}
