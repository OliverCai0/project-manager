/**
 * Cloud runners on AWS (PM-61): the owner starts/stops/terminates EC2 instances from the web, with
 * spend guardrails. Every lifecycle call goes through an injected `Ec2Client` so this is built and
 * tested entirely against an in-memory fake — the real AWS client (using the PM-59 Vercel OIDC
 * role) is only wired when AWS env is configured, so there is no spend until the owner opts in.
 *
 * Guardrails enforced here (never only in the UI):
 *  - start is owner-only (`user:` principal); agent tokens get 403.
 *  - a start must name an allow-listed instance type and carry an auto-stop timer (0 < h ≤ 24).
 *  - a start is refused if month-to-date spend plus the new instance's projected cost (its full
 *    timer at its hourly price) would exceed the monthly cap.
 * AWS is the real source of truth for an instance's lifecycle; the `cloud_instances` table records
 * what we launched, its timer and its notional hourly price for the spend display and cap check.
 */
import { type CloudInstance, cloudInstances, type Db } from "@pm/db";
import { AWS_MAX_AUTO_STOP_HOURS, awsInstanceType, type StartInstanceInput } from "@pm/shared";
import { and, desc, eq, lt } from "drizzle-orm";
import { ApiError, conflict, notFound } from "../errors";
import { recordActivity } from "./activity";

/** Minimal EC2 surface the service needs. The real client calls AWS; the fake records nothing and
 *  returns synthetic ids (the `cloud_instances` table, shared across requests, holds all state). */
export interface Ec2Client {
  runInstance(input: {
    instanceType: string;
    name: string;
    autoStopAt: Date;
    sandbox: boolean;
  }): Promise<{ instanceId: string }>;
  stopInstance(instanceId: string): Promise<void>;
  terminateInstance(instanceId: string): Promise<void>;
}

/** Resolved AWS configuration, or absence of it (page shows "AWS not set up", actions disabled). */
export interface AwsInfraConfig {
  /** Region instances launch in (from PM_AWS_REGION), or null in sandbox. */
  region: string | null;
  /** Month-to-date spend cap in USD. A start that would exceed it is refused. */
  capUsd: number;
  /** True when the in-memory fake client is in use (local dev / CI) — never real spend. */
  sandbox: boolean;
}

export interface CloudInstanceDto extends CloudInstance {
  /** Running time so far, in seconds (launchedAt → stoppedAt, or → now while running). */
  elapsedSeconds: number;
  /** Notional spend to date for this instance (running time × hourly price). */
  estSpendUsd: number;
}

export interface InfraStatus {
  sandbox: boolean;
  region: string | null;
  capUsd: number;
  /** Notional spend so far this calendar month across all instances. */
  mtdSpendUsd: number;
  instances: CloudInstanceDto[];
}

const HOUR_MS = 3_600_000;

function startOfMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Total notional spend for one instance over its whole life (not month-scoped). */
function instanceSpendUsd(inst: CloudInstance, now: Date): number {
  const end = inst.stoppedAt ?? now;
  const runtimeMs = Math.max(0, end.getTime() - inst.launchedAt.getTime());
  return (runtimeMs / HOUR_MS) * inst.usdPerHour;
}

/** Portion of an instance's spend that falls inside the current calendar month (handles instances
 *  that span the month boundary). */
function instanceSpendThisMonthUsd(inst: CloudInstance, now: Date): number {
  const start = Math.max(inst.launchedAt.getTime(), startOfMonthUtc(now).getTime());
  const end = (inst.stoppedAt ?? now).getTime();
  const runtimeMs = Math.max(0, end - start);
  return (runtimeMs / HOUR_MS) * inst.usdPerHour;
}

/** Month-to-date spend across every instance (running, stopped or terminated). */
export function mtdSpendUsd(instances: CloudInstance[], now: Date): number {
  return instances.reduce((sum, inst) => sum + instanceSpendThisMonthUsd(inst, now), 0);
}

function toDto(inst: CloudInstance, now: Date): CloudInstanceDto {
  const end = inst.stoppedAt ?? now;
  return {
    ...inst,
    elapsedSeconds: Math.max(0, Math.floor((end.getTime() - inst.launchedAt.getTime()) / 1000)),
    estSpendUsd: instanceSpendUsd(inst, now),
  };
}

function requireOwner(actor: string) {
  if (!actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", "Only the owner can control cloud runners");
  }
}

async function getByInstanceId(db: Db, instanceId: string): Promise<CloudInstance> {
  const [row] = await db
    .select()
    .from(cloudInstances)
    .where(eq(cloudInstances.instanceId, instanceId))
    .limit(1);
  if (!row) throw notFound(`Instance ${instanceId}`);
  return row;
}

/**
 * Start a cloud runner. Owner-only. Validates the instance type (allow-list), the mandatory timer,
 * and the spend cap *before* asking the EC2 client to launch anything, then records the instance.
 */
export async function startInstance(
  db: Db,
  actor: string,
  client: Ec2Client,
  config: AwsInfraConfig,
  input: StartInstanceInput,
): Promise<CloudInstanceDto> {
  requireOwner(actor);

  const type = awsInstanceType(input.instanceType);
  if (!type) {
    throw new ApiError(
      422,
      "instance_type_not_allowed",
      `Instance type ${input.instanceType} is not on the allow-list`,
    );
  }
  if (!(input.autoStopHours > 0)) {
    throw new ApiError(422, "timer_required", "An auto-stop timer is required");
  }
  if (input.autoStopHours > AWS_MAX_AUTO_STOP_HOURS) {
    throw new ApiError(
      422,
      "timer_too_long",
      `The auto-stop timer may not exceed ${AWS_MAX_AUTO_STOP_HOURS}h`,
    );
  }

  const now = new Date();
  const existing = await db.select().from(cloudInstances);
  const mtd = mtdSpendUsd(existing, now);
  const projected = type.usdPerHour * input.autoStopHours;
  if (mtd + projected > config.capUsd) {
    throw new ApiError(
      409,
      "spend_cap_exceeded",
      `Starting this instance would bring month-to-date spend ($${mtd.toFixed(2)}) plus its projected cost ($${projected.toFixed(2)}) over the $${config.capUsd.toFixed(2)} monthly cap`,
      { mtdSpendUsd: mtd, projectedUsd: projected, capUsd: config.capUsd },
    );
  }

  const autoStopAt = new Date(now.getTime() + input.autoStopHours * HOUR_MS);
  const name = input.name ?? `pm-runner-${now.getTime().toString(36)}`;
  const { instanceId } = await client.runInstance({
    instanceType: type.type,
    name,
    autoStopAt,
    sandbox: config.sandbox,
  });

  const [row] = await db
    .insert(cloudInstances)
    .values({
      instanceId,
      name,
      instanceType: type.type,
      usdPerHour: type.usdPerHour,
      region: config.region,
      state: "running",
      autoStopAt,
      launchedBy: actor,
      launchedAt: now,
      sandbox: config.sandbox,
    })
    .returning();
  if (!row) throw new Error("insert failed");

  await recordActivity(db, {
    actor,
    type: "infra.instance.started",
    data: {
      instanceId,
      instanceType: type.type,
      usdPerHour: type.usdPerHour,
      autoStopAt: autoStopAt.toISOString(),
      projectedUsd: projected,
    },
  });
  return toDto(row, now);
}

async function setStopped(
  db: Db,
  actor: string,
  client: Ec2Client,
  instanceId: string,
  nextState: "stopped" | "terminated",
): Promise<CloudInstanceDto> {
  requireOwner(actor);
  const row = await getByInstanceId(db, instanceId);
  if (row.state === "terminated") throw conflict(`Instance ${instanceId} is already terminated`);
  if (nextState === "stopped" && row.state === "stopped") {
    return toDto(row, new Date()); // idempotent: already stopped
  }

  if (nextState === "terminated") await client.terminateInstance(instanceId);
  else await client.stopInstance(instanceId);

  const now = new Date();
  const [updated] = await db
    .update(cloudInstances)
    .set({ state: nextState, stoppedAt: row.stoppedAt ?? now })
    .where(eq(cloudInstances.id, row.id))
    .returning();
  if (!updated) throw new Error("update failed");
  await recordActivity(db, {
    actor,
    type: nextState === "terminated" ? "infra.instance.terminated" : "infra.instance.stopped",
    data: { instanceId, instanceType: row.instanceType },
  });
  return toDto(updated, now);
}

/** Stop a running instance (owner-only). Keeps the record; it can no longer accrue spend. */
export function stopInstance(db: Db, actor: string, client: Ec2Client, instanceId: string) {
  return setStopped(db, actor, client, instanceId, "stopped");
}

/** Terminate an instance (owner-only): irreversible at AWS; the record is kept for the spend log. */
export function terminateInstance(db: Db, actor: string, client: Ec2Client, instanceId: string) {
  return setStopped(db, actor, client, instanceId, "terminated");
}

export async function listInstances(db: Db, config: AwsInfraConfig, now = new Date()): Promise<InfraStatus> {
  const rows = await db.select().from(cloudInstances).orderBy(desc(cloudInstances.launchedAt));
  return {
    sandbox: config.sandbox,
    region: config.region,
    capUsd: config.capUsd,
    mtdSpendUsd: mtdSpendUsd(rows, now),
    instances: rows.map((r) => toDto(r, now)),
  };
}

/**
 * Daily backstop (PM-61): stop every running instance whose auto-stop timer has passed. Safety net
 * behind the runner's own idle poweroff (PM-60) — if a runner dies without powering off, this
 * still halts its spend. Best-effort per instance: an EC2 error leaves the instance running so the
 * next backstop retries it. Returns the ids actually stopped.
 */
export async function stopExpiredInstances(db: Db, client: Ec2Client, now = new Date()): Promise<string[]> {
  const expired = await db
    .select()
    .from(cloudInstances)
    .where(and(eq(cloudInstances.state, "running"), lt(cloudInstances.autoStopAt, now)));
  const stopped: string[] = [];
  for (const row of expired) {
    try {
      await client.stopInstance(row.instanceId);
    } catch {
      continue; // leave it running; retried next backstop
    }
    await db
      .update(cloudInstances)
      .set({ state: "stopped", stoppedAt: now })
      .where(eq(cloudInstances.id, row.id));
    await recordActivity(db, {
      actor: "system:backstop",
      type: "infra.instance.auto_stopped",
      data: { instanceId: row.instanceId, autoStopAt: row.autoStopAt.toISOString() },
    });
    stopped.push(row.instanceId);
  }
  return stopped;
}

/** In-memory fake EC2 client: used in local dev, the critical E2E suite, and unit tests. Stateless
 *  — the `cloud_instances` table holds all state — so it only mints a synthetic instance id. */
export function fakeEc2Client(): Ec2Client {
  let seq = 0;
  return {
    async runInstance() {
      seq += 1;
      const rand = Math.random().toString(16).slice(2, 10);
      return { instanceId: `i-fake${rand}${seq.toString(36)}` };
    },
    async stopInstance() {},
    async terminateInstance() {},
  };
}
