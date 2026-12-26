/**
 * Runs: leased attempts by an agent (on a runner) at an issue.
 *
 * Invariants
 * - An issue has at most one active run (claimed/running). Claiming locks the issue row with
 *   FOR UPDATE SKIP LOCKED and flips it to in_progress + assignee in the same transaction, so two
 *   concurrent claims can never pick the same issue.
 * - Leases expire. Expired runs are swept before every claim: the issue goes back to `todo`
 *   (or `blocked` after MAX_RUN_ATTEMPTS) so work is never silently stuck.
 * - A global pause setting makes claims return nothing; heartbeats report it so runners stop.
 */
import {
  apps,
  comments,
  type Db,
  issues,
  type Run,
  runEvents,
  runnerEvents,
  runnerSamples,
  runners,
  runs,
  settings,
} from "@pm/db";
import {
  type AddRunUsageInput,
  type AppendRunEventsInput,
  type ClaimRunInput,
  type FinishRunInput,
  isInfraError,
  MAX_RUN_ATTEMPTS,
  mergeRunUsage,
  type ResolvedAgentProfile,
  RUN_LEASE_SECONDS,
  RUNNER_ONLINE_WINDOW_MS,
  type RunHeartbeatInput,
  type RunnerCommand,
  type RunnerHeartbeatInput,
  type RunStatus,
  redactSecrets,
  runnerStatus,
  type SetPauseInput,
  UNCLAIMABLE_LABELS,
} from "@pm/shared";
import { and, asc, desc, eq, gt, inArray, lt, notInArray, sql } from "drizzle-orm";
import { ApiError, conflict, notFound } from "../errors";
import { recordActivity } from "./activity";
import { type IssueDto, resolveIssue } from "./issues";
import { resolveProfileForIssue } from "./profiles";

const PAUSE_KEY = "runners.paused";
const leaseUntil = () => new Date(Date.now() + RUN_LEASE_SECONDS * 1000);
/** Downsample `runner_samples` to at most one row per runner per minute (PM-36). */
const SAMPLE_INTERVAL_MS = 60_000;
/** Prune samples older than this on every heartbeat (PM-36). */
const SAMPLE_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** After this many *consecutive* infra-classified cancellations an issue is blocked (PM-47). */
const MAX_INFRA_CANCELS = Math.max(1, Number(process.env.PM_MAX_INFRA_CANCELS) || 5);
/** Keep only the last ~50 structured runner events (PM-57). */
const MAX_RUNNER_EVENTS = 50;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function rowsOf<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? (res as T[])) as T[];
}

// ---------- pause ----------

export async function getPauseState(db: Db | Tx): Promise<{ paused: boolean; reason?: string; by?: string }> {
  const [row] = await db.select().from(settings).where(eq(settings.key, PAUSE_KEY)).limit(1);
  const v = (row?.value ?? {}) as { paused?: boolean; reason?: string };
  return { paused: !!v.paused, reason: v.reason, by: row?.updatedBy };
}

export async function setPauseState(db: Db, actor: string, input: SetPauseInput) {
  const value = { paused: input.paused, reason: input.reason };
  await db.transaction(async (tx) => {
    await tx
      .insert(settings)
      .values({ key: PAUSE_KEY, value, updatedBy: actor })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedBy: actor, updatedAt: new Date() } });
    await recordActivity(tx, {
      actor,
      type: input.paused ? "runners.paused" : "runners.resumed",
      data: value,
    });
  });
  return getPauseState(db);
}

// ---------- runners ----------

/** Appends a redacted structured event and prunes to the last ~50 for this runner (PM-57). */
async function insertRunnerEvent(db: Db | Tx, runnerId: string, type: string, message: string) {
  await db.insert(runnerEvents).values({ runnerId, type, message: redactSecrets(message) });
  const keep = await db
    .select({ id: runnerEvents.id })
    .from(runnerEvents)
    .where(eq(runnerEvents.runnerId, runnerId))
    .orderBy(desc(runnerEvents.id))
    .limit(MAX_RUNNER_EVENTS);
  const keepIds = keep.map((r) => r.id);
  if (keepIds.length === MAX_RUNNER_EVENTS) {
    await db
      .delete(runnerEvents)
      .where(and(eq(runnerEvents.runnerId, runnerId), notInArray(runnerEvents.id, keepIds)));
  }
}

export async function runnerHeartbeat(db: Db, principal: string, input: RunnerHeartbeatInput) {
  const [existing] = await db.select().from(runners).where(eq(runners.name, input.name)).limit(1);
  if (existing && existing.principal !== principal) {
    throw new ApiError(403, "forbidden", `Runner ${input.name} belongs to ${existing.principal}`);
  }
  const now = new Date();
  const stats = input.stats;
  const values = {
    name: input.name,
    principal,
    hostname: input.hostname,
    version: input.version,
    capabilities: input.capabilities,
    lastHeartbeatAt: now,
    availableMemoryBytes: stats?.availableMemoryBytes ?? null,
    swapUsedBytes: stats?.swapUsedBytes ?? null,
    loadAvg1: stats?.loadAvg?.[0] ?? null,
    loadAvg5: stats?.loadAvg?.[1] ?? null,
    loadAvg15: stats?.loadAvg?.[2] ?? null,
    cpuCount: stats?.cpuCount ?? null,
    activeRunsCount: stats?.activeRuns ?? null,
    lastPreflightProblem: input.lastPreflightProblem ?? null,
  };
  let [runner] = await db
    .insert(runners)
    .values(values)
    .onConflictDoUpdate({ target: runners.name, set: values })
    .returning();
  if (!runner) throw new Error("upsert failed");

  // Acknowledge a command delivered by a previous heartbeat response (PM-57): only once, and only
  // the command actually pending (an ack for a since-superseded command is ignored).
  if (input.ack && runner.pendingCommand === input.ack) {
    const draining = input.ack === "drain" ? true : input.ack === "resume" ? false : runner.draining;
    const [acked] = await db
      .update(runners)
      .set({
        draining,
        pendingCommand: null,
        pendingCommandAt: null,
        lastCommand: input.ack,
        lastCommandAt: now,
        lastCommandBy: runner.pendingCommandBy,
      })
      .where(eq(runners.id, runner.id))
      .returning();
    if (acked) runner = acked;
    await insertRunnerEvent(db, runner.id, "command", `${input.ack} acknowledged by runner`);
    await recordActivity(db, {
      actor: principal,
      type: "runner.command.acked",
      data: { runner: runner.name, command: input.ack },
    });
  }

  for (const e of input.events ?? []) {
    await insertRunnerEvent(db, runner.id, e.type, e.message);
  }

  if (stats) {
    const [lastSample] = await db
      .select({ createdAt: runnerSamples.createdAt })
      .from(runnerSamples)
      .where(eq(runnerSamples.runnerId, runner.id))
      .orderBy(desc(runnerSamples.createdAt))
      .limit(1);
    if (!lastSample || now.getTime() - lastSample.createdAt.getTime() >= SAMPLE_INTERVAL_MS) {
      await db.insert(runnerSamples).values({
        runnerId: runner.id,
        availableMemoryBytes: values.availableMemoryBytes,
        swapUsedBytes: values.swapUsedBytes,
        loadAvg1: values.loadAvg1,
        cpuCount: values.cpuCount,
        activeRuns: values.activeRunsCount,
        createdAt: now,
      });
    }
  }
  await db
    .delete(runnerSamples)
    .where(lt(runnerSamples.createdAt, new Date(now.getTime() - SAMPLE_RETENTION_MS)));

  return {
    runner,
    draining: runner.draining,
    command: runner.pendingCommand
      ? { type: runner.pendingCommand as RunnerCommand, issuedAt: runner.pendingCommandAt }
      : null,
    ...(await getPauseState(db)),
  };
}

export async function listRunners(db: Db) {
  const rows = await db.select().from(runners).orderBy(asc(runners.name));
  const active = await db
    .select({
      runnerId: runs.runnerId,
      id: runs.id,
      issueId: runs.issueId,
      status: runs.status,
      startedAt: runs.startedAt,
      appKey: apps.key,
      number: issues.number,
      title: issues.title,
    })
    .from(runs)
    .innerJoin(issues, eq(issues.id, runs.issueId))
    .innerJoin(apps, eq(apps.id, runs.appId))
    .where(inArray(runs.status, ["claimed", "running"]));
  return rows.map((r) => ({
    ...r,
    status: runnerStatus(r.lastHeartbeatAt),
    online: Date.now() - r.lastHeartbeatAt.getTime() < RUNNER_ONLINE_WINDOW_MS,
    activeRuns: active
      .filter((a) => a.runnerId === r.id)
      .map(({ appKey, number, title, runnerId: _, ...run }) => ({
        ...run,
        issueRef: `${appKey}-${number}`,
        issueTitle: title,
      })),
  }));
}

/**
 * Owner-only remote control (PM-57): queues a command for delivery on the runner's next
 * heartbeat. Overwrites any not-yet-acknowledged command (the owner's latest click wins).
 */
export async function issueRunnerCommand(db: Db, actor: string, name: string, command: RunnerCommand) {
  if (!actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", "Only the owner can control runners");
  }
  const [runner] = await db.select().from(runners).where(eq(runners.name, name)).limit(1);
  if (!runner) throw notFound(`Runner ${name}`);
  const [updated] = await db
    .update(runners)
    .set({ pendingCommand: command, pendingCommandAt: new Date(), pendingCommandBy: actor })
    .where(eq(runners.id, runner.id))
    .returning();
  if (!updated) throw new Error("update failed");
  await insertRunnerEvent(db, runner.id, "command", `${command} requested by ${actor}`);
  await recordActivity(db, { actor, type: "runner.command.issued", data: { runner: name, command } });
  return updated;
}

export async function listRunnerEvents(db: Db, name: string, limit = 50) {
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.name, name)).limit(1);
  if (!runner) throw notFound(`Runner ${name}`);
  const rows = await db
    .select()
    .from(runnerEvents)
    .where(eq(runnerEvents.runnerId, runner.id))
    .orderBy(desc(runnerEvents.id))
    .limit(limit);
  return rows.reverse();
}

export type RunnerDto = Awaited<ReturnType<typeof listRunners>>[number];

async function getRunnerByName(db: Db | Tx, name: string, principal: string) {
  const [runner] = await db.select().from(runners).where(eq(runners.name, name)).limit(1);
  if (!runner)
    throw new ApiError(409, "conflict", `Runner ${name} is not registered (send a heartbeat first)`);
  if (runner.principal !== principal) throw new ApiError(403, "forbidden", `Runner ${name} is not yours`);
  return runner;
}

// ---------- lease sweeping ----------

/** Re-queue issues whose active run's lease expired. Safe to call often. Returns expired run ids. */
export async function expireStaleRuns(db: Db): Promise<string[]> {
  return db.transaction(async (tx) => {
    const stale = await tx
      .select()
      .from(runs)
      .where(and(inArray(runs.status, ["claimed", "running"]), lt(runs.leaseExpiresAt, new Date())))
      .for("update", { skipLocked: true });
    for (const run of stale) {
      await tx
        .update(runs)
        .set({ status: "expired", finishedAt: new Date(), error: "lease expired" })
        .where(eq(runs.id, run.id));
      await requeueIssue(tx, run, "run.expired", "lease expired");
    }
    return stale.map((r) => r.id);
  });
}

/**
 * Return an issue to the queue after a failed/expired/cancelled run (or block it after too many
 * attempts). `infra` marks a cancellation classified as an infrastructure problem (PM-47): these
 * never burn an attempt, so without a separate cap an issue that always produces an infra-looking
 * error would retry forever. The streak resets on any non-infra outcome (success, genuine
 * failure, or a non-infra cancellation).
 */
async function requeueIssue(
  tx: Tx,
  run: Run,
  type: string,
  reason: string,
  countAttempt = true,
  infra = false,
) {
  const [issue] = await tx.select().from(issues).where(eq(issues.id, run.issueId)).limit(1);
  if (!issue) return;
  // Only touch the issue if it is still owned by this run's agent and in progress.
  if (issue.state !== "in_progress" || issue.assignee !== run.agent) return;
  const attempts = issue.attemptCount + (countAttempt ? 1 : 0);
  const infraCancels = infra ? issue.infraCancelCount + 1 : 0;
  const blockedByAttempts = attempts >= MAX_RUN_ATTEMPTS;
  const blockedByInfra = infraCancels >= MAX_INFRA_CANCELS;
  const blocked = blockedByAttempts || blockedByInfra;
  await tx
    .update(issues)
    .set({
      attemptCount: attempts,
      infraCancelCount: infraCancels,
      state: blocked ? "blocked" : "todo",
      assignee: null,
    })
    .where(eq(issues.id, issue.id));
  await recordActivity(tx, {
    actor: run.agent,
    type,
    appId: issue.appId,
    issueId: issue.id,
    data: { runId: run.id, reason, attempts, infraCancels, nextState: blocked ? "blocked" : "todo" },
  });
  if (blockedByInfra) {
    const recent = await tx
      .select({ error: runs.error, createdAt: runs.createdAt })
      .from(runs)
      .where(and(eq(runs.issueId, issue.id), eq(runs.status, "cancelled")))
      .orderBy(desc(runs.createdAt))
      .limit(infraCancels);
    const list = recent
      .reverse()
      .map((r, i) => `${i + 1}. ${r.error ?? "(no error recorded)"}`)
      .join("\n");
    await tx.insert(comments).values({
      issueId: issue.id,
      author: run.agent,
      body: `Blocked after ${infraCancels} consecutive infrastructure-classified cancellations (no genuine failure or success in between). Recent errors:\n\n${list}`,
    });
  }
}

// ---------- claim ----------

export interface ClaimResult {
  run: Run | null;
  issue: IssueDto | null;
  paused: boolean;
  /** Execution profile resolved for the claimed issue (PM-38); the runner applies it. */
  profile?: ResolvedAgentProfile;
}

export async function claimRun(db: Db, principal: string, input: ClaimRunInput): Promise<ClaimResult> {
  await expireStaleRuns(db);
  const pause = await getPauseState(db);
  if (pause.paused) return { run: null, issue: null, paused: true };

  const runner = await getRunnerByName(db, input.runnerName, principal);

  const claimed = await db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      select i.id, a.key as app_key
      from issues i
      join apps a on a.id = i.app_id
      where i.state = 'todo'
        and i.assignee is null
        and a.key in (${sql.join(
          input.appKeys.map((k) => sql`${k}`),
          sql`, `,
        )})
        and not (i.labels && array[${sql.join(
          UNCLAIMABLE_LABELS.map((l) => sql`${l}`),
          sql`, `,
        )}]::text[])
        and not exists (
          select 1 from issue_dependencies d
          join issues b on b.id = d.blocked_by_id
          where d.issue_id = i.id and b.state not in ('done', 'cancelled')
        )
        and not exists (
          select 1 from runs r where r.issue_id = i.id and r.status in ('claimed', 'running')
        )
      order by case when i.priority = 0 then 5 else i.priority end, i.number
      limit 1
      for update of i skip locked
    `);
    const picked = rowsOf<{ id: string; app_key: string }>(res)[0];
    if (!picked) return null;

    const [issue] = await tx
      .update(issues)
      .set({ state: "in_progress", assignee: input.agent })
      .where(eq(issues.id, picked.id))
      .returning();
    if (!issue) return null;
    // PM-38: resolve the execution profile (model, time limit, tools) and record it on the run.
    const profile = await resolveProfileForIssue(tx, {
      labels: issue.labels,
      riskLevel: issue.riskLevel,
      appKey: picked.app_key,
    });
    const [run] = await tx
      .insert(runs)
      .values({
        issueId: issue.id,
        appId: issue.appId,
        runnerId: runner.id,
        agent: input.agent,
        status: "claimed",
        attempt: issue.attemptCount + 1,
        leaseExpiresAt: leaseUntil(),
        profile: profile.name,
        model: profile.model,
      })
      .returning();
    if (!run) throw new Error("insert failed");
    await recordActivity(tx, {
      actor: principal,
      type: "run.claimed",
      appId: issue.appId,
      issueId: issue.id,
      data: {
        runId: run.id,
        runner: runner.name,
        agent: input.agent,
        attempt: run.attempt,
        profile: profile.name,
        model: profile.model,
      },
    });
    return { run, issueId: issue.id, profile };
  });

  if (!claimed) return { run: null, issue: null, paused: false };
  return {
    run: claimed.run,
    issue: await resolveIssue(db, claimed.issueId),
    paused: false,
    profile: claimed.profile,
  };
}

// ---------- lifecycle ----------

async function getOwnedRun(db: Db | Tx, runId: string, principal: string): Promise<Run> {
  const [row] = await db
    .select({ run: runs, runnerPrincipal: runners.principal })
    .from(runs)
    .leftJoin(runners, eq(runners.id, runs.runnerId))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!row) throw notFound(`Run ${runId}`);
  if (row.runnerPrincipal !== principal)
    throw new ApiError(403, "forbidden", "Run belongs to another runner");
  return row.run;
}

const isActive = (s: RunStatus) => s === "claimed" || s === "running";

export async function heartbeatRun(db: Db, principal: string, runId: string, input: RunHeartbeatInput) {
  const run = await getOwnedRun(db, runId, principal);
  if (!isActive(run.status)) {
    // Tell the runner to stop: its lease is gone (expired/cancelled) or the run is finished.
    return { run, continue: false, paused: (await getPauseState(db)).paused };
  }
  const startedAt = input.status === "running" && !run.startedAt ? new Date() : undefined;
  const [updated] = await db
    .update(runs)
    .set({
      leaseExpiresAt: leaseUntil(),
      ...(input.status ? { status: input.status } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      ...(startedAt ? { startedAt } : {}),
    })
    .where(and(eq(runs.id, run.id), inArray(runs.status, ["claimed", "running"])))
    .returning();
  const pause = await getPauseState(db);
  return { run: updated ?? run, continue: !!updated, paused: pause.paused };
}

export async function appendRunEvents(db: Db, principal: string, runId: string, input: AppendRunEventsInput) {
  const run = await getOwnedRun(db, runId, principal);
  await db
    .insert(runEvents)
    .values(
      input.events.map((e) => ({ runId: run.id, type: e.type, message: e.message, data: e.data ?? null })),
    );
  return { appended: input.events.length };
}

export async function finishRun(db: Db, principal: string, runId: string, input: FinishRunInput) {
  return db.transaction(async (tx) => {
    const run = await getOwnedRun(tx, runId, principal);
    if (!isActive(run.status)) throw conflict(`Run is already ${run.status}`);
    const [updated] = await tx
      .update(runs)
      .set({
        status: input.status,
        finishedAt: new Date(),
        summary: input.summary,
        error: input.error,
        branch: input.branch ?? run.branch,
        prUrl: input.prUrl,
        usage: input.usage ?? null,
      })
      .where(eq(runs.id, run.id))
      .returning();
    if (!updated) throw notFound(`Run ${runId}`);
    if (input.status === "succeeded") {
      // A success ends any consecutive infra-cancel streak (PM-47). The agent moves the issue
      // itself (e.g. to in_review/done) via the issues API.
      await tx.update(issues).set({ infraCancelCount: 0 }).where(eq(issues.id, run.issueId));
      await recordActivity(tx, {
        actor: run.agent,
        type: "run.succeeded",
        appId: run.appId,
        issueId: run.issueId,
        data: { runId: run.id, prUrl: input.prUrl, summary: input.summary?.slice(0, 500) },
      });
    } else {
      // Cancellations (pause, shutdown, lost lease, infra errors) are not the agent's fault:
      // don't burn an attempt. Infra-classified cancellations instead count toward a separate
      // per-issue cap (PM-47) so an issue that always errors the same way doesn't retry forever.
      const reason = input.error ?? input.status;
      await requeueIssue(
        tx,
        run,
        `run.${input.status}`,
        reason,
        input.status === "failed",
        input.status === "cancelled" && isInfraError(reason),
      );
    }
    return updated;
  });
}

/** Additively merges usage into a run regardless of its status (PM-66: the PR keeper's
 *  conflict-resolution step runs after the run that opened the PR has already finished). */
export async function addRunUsage(db: Db, principal: string, runId: string, input: AddRunUsageInput) {
  return db.transaction(async (tx) => {
    const run = await getOwnedRun(tx, runId, principal);
    const [updated] = await tx
      .update(runs)
      .set({ usage: mergeRunUsage(run.usage ?? undefined, input.usage) ?? null })
      .where(eq(runs.id, run.id))
      .returning();
    if (!updated) throw notFound(`Run ${runId}`);
    return updated;
  });
}

// ---------- queries ----------

export async function getRun(db: Db, runId: string) {
  const [row] = await db
    .select({
      run: runs,
      runnerName: runners.name,
      appKey: apps.key,
      number: issues.number,
      title: issues.title,
    })
    .from(runs)
    .innerJoin(issues, eq(issues.id, runs.issueId))
    .innerJoin(apps, eq(apps.id, runs.appId))
    .leftJoin(runners, eq(runners.id, runs.runnerId))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!row) throw notFound(`Run ${runId}`);
  return {
    ...row.run,
    runnerName: row.runnerName,
    issueRef: `${row.appKey}-${row.number}`,
    issueTitle: row.title,
  };
}

export async function listRuns(
  db: Db,
  opts: { issueRef?: string; status?: RunStatus[]; limit?: number } = {},
) {
  const where = [];
  if (opts.issueRef) where.push(eq(runs.issueId, (await resolveIssue(db, opts.issueRef)).id));
  if (opts.status?.length) where.push(inArray(runs.status, opts.status));
  const rows = await db
    .select({
      run: runs,
      runnerName: runners.name,
      appKey: apps.key,
      number: issues.number,
      title: issues.title,
    })
    .from(runs)
    .innerJoin(issues, eq(issues.id, runs.issueId))
    .innerJoin(apps, eq(apps.id, runs.appId))
    .leftJoin(runners, eq(runners.id, runs.runnerId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(runs.createdAt))
    .limit(opts.limit ?? 50);
  return rows.map((r) => ({
    ...r.run,
    runnerName: r.runnerName,
    issueRef: `${r.appKey}-${r.number}`,
    issueTitle: r.title,
  }));
}

export async function listRunEvents(db: Db, runId: string, afterId = 0, limit = 500) {
  return db
    .select()
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), gt(runEvents.id, afterId)))
    .orderBy(asc(runEvents.id))
    .limit(limit);
}
