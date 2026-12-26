/**
 * Daily digest (PM-63): one morning notification summarizing the last 24h, plus the /digest page.
 * Computed deterministically from the database (no model calls). Sent from the scheduled alerts
 * check (PM-55) — the first check after PM_DIGEST_HOUR (default 8) in PM_DIGEST_TZ (default
 * America/New_York) — at most once per local day, even with concurrent checks.
 */
import { activity, alerts, apps, type Db, issues, runs, settings } from "@pm/db";
import { and, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { Notifier } from "./alerts";
import { listReadyIssues } from "./issues";

const DIGEST_KEY = "digest.lastSent";
const DAY_MS = 24 * 60 * 60_000;
const INCIDENT_KINDS = ["runner_offline", "runner_idle", "prod_smoke_failed"];
const NEEDS_OWNER_LABEL = "needs-owner";

export interface DigestIssue {
  ref: string;
  title: string;
  prUrl?: string | null;
}

export interface Digest {
  since: Date;
  until: Date;
  shipped: DigestIssue[];
  /** Open PRs (issues in review with a PR). `waitingOn` = who has to act next. */
  openPrs: (DigestIssue & { waitingOn: "owner" | "checks" })[];
  blocked: DigestIssue[];
  needsOwner: DigestIssue[];
  readyCount: number;
  incidents: { title: string; firedAt: Date; resolvedAt: Date | null }[];
}

export async function computeDigest(db: Db, now = new Date()): Promise<Digest> {
  const since = new Date(now.getTime() - DAY_MS);
  const ref = (r: { appKey: string; number: number }) => `${r.appKey}-${r.number}`;

  const latestPr = async (issueIds: string[]) => {
    if (!issueIds.length) return new Map<string, string>();
    const rows = await db
      .select({ issueId: runs.issueId, prUrl: runs.prUrl })
      .from(runs)
      .where(and(inArray(runs.issueId, issueIds), isNotNull(runs.prUrl)))
      .orderBy(desc(runs.createdAt));
    const m = new Map<string, string>();
    for (const r of rows) if (r.prUrl && !m.has(r.issueId)) m.set(r.issueId, r.prUrl);
    return m;
  };

  // Shipped: moved to done in the window (activity log) and still done.
  const doneRows = await db
    .selectDistinct({ id: issues.id, number: issues.number, title: issues.title, appKey: apps.key })
    .from(activity)
    .innerJoin(issues, eq(issues.id, activity.issueId))
    .innerJoin(apps, eq(apps.id, issues.appId))
    .where(
      and(
        eq(activity.type, "issue.state_changed"),
        gt(activity.createdAt, since),
        sql`${activity.data} -> 'changes' -> 'state' ->> 'to' = 'done'`,
        eq(issues.state, "done"),
      ),
    );
  const shippedPrs = await latestPr(doneRows.map((r) => r.id));
  const shipped = doneRows
    .map((r) => ({ ref: ref(r), title: r.title, prUrl: shippedPrs.get(r.id) ?? null }))
    .sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));

  // Board state right now.
  const open = await db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      state: issues.state,
      labels: issues.labels,
      riskLevel: issues.riskLevel,
      appKey: apps.key,
    })
    .from(issues)
    .innerJoin(apps, eq(apps.id, issues.appId))
    .where(inArray(issues.state, ["todo", "in_progress", "in_review", "blocked"]));
  const inReview = open.filter((i) => i.state === "in_review");
  const reviewPrs = await latestPr(inReview.map((i) => i.id));
  const openPrs = inReview
    .filter((i) => reviewPrs.has(i.id))
    .map((i) => ({
      ref: ref(i),
      title: i.title,
      prUrl: reviewPrs.get(i.id),
      // Only low-risk work can be merged by the runner itself (PM-25/PM-62); the rest needs a review.
      waitingOn: (i.riskLevel === "low" ? "checks" : "owner") as "owner" | "checks",
    }));
  const blocked = open.filter((i) => i.state === "blocked").map((i) => ({ ref: ref(i), title: i.title }));
  const needsOwner = open
    .filter((i) => i.state !== "blocked" && i.labels.includes(NEEDS_OWNER_LABEL))
    .map((i) => ({ ref: ref(i), title: i.title }));

  let readyCount = 0;
  for (const a of await db.select({ key: apps.key }).from(apps)) {
    readyCount += (await listReadyIssues(db, a.key, { limit: 100 })).length;
  }

  const incidents = await db
    .select({ title: alerts.title, firedAt: alerts.firedAt, resolvedAt: alerts.resolvedAt })
    .from(alerts)
    .where(and(inArray(alerts.kind, INCIDENT_KINDS), gt(alerts.firedAt, since)))
    .orderBy(desc(alerts.firedAt));

  return { since, until: now, shipped, openPrs, blocked, needsOwner, readyCount, incidents };
}

/** One-line headline + short body for the phone notification. */
export function formatDigestNotification(d: Digest): { title: string; body: string } {
  const waiting = d.openPrs.filter((p) => p.waitingOn === "owner").length;
  const parts = [
    `${d.shipped.length} shipped`,
    `${d.openPrs.length} open PR${d.openPrs.length === 1 ? "" : "s"}${waiting ? ` (${waiting} need you)` : ""}`,
    `${d.blocked.length} blocked`,
    `${d.readyCount} ready`,
  ];
  const lines: string[] = [];
  if (d.shipped.length) lines.push(`Shipped: ${d.shipped.map((s) => s.ref).join(", ")}`);
  const mine = d.openPrs.filter((p) => p.waitingOn === "owner");
  if (mine.length) lines.push(`Needs your review: ${mine.map((p) => p.ref).join(", ")}`);
  if (d.blocked.length) lines.push(`Blocked: ${d.blocked.map((b) => b.ref).join(", ")}`);
  if (d.needsOwner.length) lines.push(`Needs you: ${d.needsOwner.map((b) => b.ref).join(", ")}`);
  if (d.incidents.length)
    lines.push(`Incidents: ${d.incidents.length} (${d.incidents.map((i) => i.title).join("; ")})`);
  if (!d.readyCount) lines.push("The work queue is empty — move something to todo.");
  return { title: `Daily digest: ${parts.join(" · ")}`, body: lines.join("\n") || "Quiet day." };
}

/** Local calendar date and hour in `timeZone`. */
export function localDateHour(now: Date, timeZone: string): { date: string; hour: number } {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

export interface DigestOptions {
  notify: Notifier;
  baseUrl?: string;
  now?: Date;
  timeZone?: string;
  hour?: number;
}

/**
 * Sends today's digest if it's past the configured hour and it hasn't been sent today. The day is
 * claimed with a conditional upsert first, so concurrent checks send exactly once; a failed
 * delivery releases the claim so the next check retries.
 */
export async function maybeSendDigest(
  db: Db,
  opts: DigestOptions,
): Promise<{ sent: boolean; reason?: string; date: string }> {
  const now = opts.now ?? new Date();
  const timeZone = opts.timeZone ?? process.env.PM_DIGEST_TZ ?? "America/New_York";
  const hour = opts.hour ?? Number(process.env.PM_DIGEST_HOUR ?? 8);
  const local = localDateHour(now, timeZone);
  if (local.hour < hour) return { sent: false, reason: "too early", date: local.date };

  const [previous] = await db.select().from(settings).where(eq(settings.key, DIGEST_KEY)).limit(1);
  const prevDate = (previous?.value as { date?: string } | undefined)?.date ?? null;
  if (prevDate === local.date) return { sent: false, reason: "already sent", date: local.date };

  // Claim: insert, or update only if the stored date is still the one we read.
  const claimed = await db
    .insert(settings)
    .values({ key: DIGEST_KEY, value: { date: local.date }, updatedBy: "system:digest" })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: { date: local.date }, updatedBy: "system:digest" },
      setWhere: sql`${settings.value} ->> 'date' is distinct from ${local.date}`,
    })
    .returning({ key: settings.key });
  if (!claimed.length) return { sent: false, reason: "already sent", date: local.date };

  const digest = await computeDigest(db, now);
  const { title, body } = formatDigestNotification(digest);
  try {
    await opts.notify({
      title,
      body,
      url: opts.baseUrl ? new URL("/digest", opts.baseUrl).toString() : undefined,
      resolved: false,
      low: true,
    });
  } catch (err) {
    // Release the claim so the next check (≈10 min later) retries.
    await db
      .update(settings)
      .set({ value: prevDate ? { date: prevDate } : {}, updatedBy: "system:digest" })
      .where(eq(settings.key, DIGEST_KEY));
    return {
      sent: false,
      reason: `delivery failed: ${err instanceof Error ? err.message : String(err)}`,
      date: local.date,
    };
  }
  return { sent: true, date: local.date };
}
