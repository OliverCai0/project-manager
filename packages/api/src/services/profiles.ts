/**
 * Agent profiles & routing rules (PM-38): configure which model, time limit and tool policy a
 * run uses without redeploying the runner. Resolution itself (`resolveAgentProfile`) is pure and
 * lives in @pm/shared; this service does the CRUD and feeds it the configured rows.
 */
import { type AgentProfile, agentProfileRules, agentProfiles, apps, type Db } from "@pm/db";
import {
  type AgentProfileSpec,
  type CreateAgentProfileInput,
  type CreateProfileRuleInput,
  type ProfileRoutingFacts,
  type ProfileRuleSpec,
  type ResolvedAgentProfile,
  resolveAgentProfile,
  type UpdateAgentProfileInput,
  type UpdateProfileRuleInput,
} from "@pm/shared";
import { asc, eq, sql } from "drizzle-orm";
import { conflict, notFound } from "../errors";
import { recordActivity } from "./activity";
import { getAppByKey } from "./apps";

type Tx = Pick<Db, "insert" | "select" | "update" | "delete" | "transaction">;

// ---------- profiles ----------

export async function listAgentProfiles(db: Db): Promise<AgentProfile[]> {
  return db.select().from(agentProfiles).orderBy(asc(agentProfiles.name));
}

export async function getAgentProfileByName(db: Db | Tx, name: string): Promise<AgentProfile> {
  const [profile] = await db.select().from(agentProfiles).where(eq(agentProfiles.name, name)).limit(1);
  if (!profile) throw notFound(`Profile ${name}`);
  return profile;
}

export async function createAgentProfile(
  db: Db,
  actor: string,
  input: CreateAgentProfileInput,
): Promise<AgentProfile> {
  const existing = await db
    .select({ id: agentProfiles.id })
    .from(agentProfiles)
    .where(eq(agentProfiles.name, input.name))
    .limit(1);
  if (existing.length) throw conflict(`Profile ${input.name} already exists`);
  return db.transaction(async (tx) => {
    const [profile] = await tx.insert(agentProfiles).values(input).returning();
    if (!profile) throw new Error("insert failed");
    await recordActivity(tx, {
      actor,
      type: "profile.created",
      data: { name: profile.name, model: profile.model },
    });
    return profile;
  });
}

export async function updateAgentProfile(
  db: Db,
  actor: string,
  name: string,
  input: UpdateAgentProfileInput,
): Promise<AgentProfile> {
  const profile = await getAgentProfileByName(db, name);
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(agentProfiles)
      .set(input)
      .where(eq(agentProfiles.id, profile.id))
      .returning();
    if (!updated) throw notFound(`Profile ${name}`);
    await recordActivity(tx, { actor, type: "profile.updated", data: { name, changes: input } });
    return updated;
  });
}

export async function deleteAgentProfile(db: Db, actor: string, name: string): Promise<{ deleted: true }> {
  const profile = await getAgentProfileByName(db, name);
  await db.transaction(async (tx) => {
    // Rules pointing at the profile cascade away with it.
    await tx.delete(agentProfiles).where(eq(agentProfiles.id, profile.id));
    await recordActivity(tx, { actor, type: "profile.deleted", data: { name } });
  });
  return { deleted: true };
}

// ---------- rules ----------

export interface ProfileRuleDto {
  id: string;
  position: number;
  label: string | null;
  riskLevel: ProfileRuleSpec["riskLevel"];
  appKey: string | null;
  profile: string;
  createdAt: Date;
  updatedAt: Date;
}

export async function listProfileRules(db: Db | Tx): Promise<ProfileRuleDto[]> {
  const rows = await db
    .select({ rule: agentProfileRules, profile: agentProfiles.name, appKey: apps.key })
    .from(agentProfileRules)
    .innerJoin(agentProfiles, eq(agentProfiles.id, agentProfileRules.profileId))
    .leftJoin(apps, eq(apps.id, agentProfileRules.appId))
    .orderBy(asc(agentProfileRules.position), asc(agentProfileRules.createdAt));
  return rows.map((r) => ({
    id: r.rule.id,
    position: r.rule.position,
    label: r.rule.label,
    riskLevel: r.rule.riskLevel,
    appKey: r.appKey,
    profile: r.profile,
    createdAt: r.rule.createdAt,
    updatedAt: r.rule.updatedAt,
  }));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getRuleById(db: Db | Tx, id: string) {
  if (!UUID_RE.test(id)) throw notFound(`Rule ${id}`);
  const [rule] = await db.select().from(agentProfileRules).where(eq(agentProfileRules.id, id)).limit(1);
  if (!rule) throw notFound(`Rule ${id}`);
  return rule;
}

export async function createProfileRule(
  db: Db,
  actor: string,
  input: CreateProfileRuleInput,
): Promise<ProfileRuleDto> {
  const profile = await getAgentProfileByName(db, input.profile);
  const appId = input.appKey ? (await getAppByKey(db, input.appKey)).id : null;
  return db.transaction(async (tx) => {
    const position =
      input.position ??
      ((
        await tx
          .select({ max: sql<number | null>`max(${agentProfileRules.position})` })
          .from(agentProfileRules)
      )[0]?.max ?? -1) + 1;
    const [rule] = await tx
      .insert(agentProfileRules)
      .values({ position, label: input.label, riskLevel: input.riskLevel, appId, profileId: profile.id })
      .returning();
    if (!rule) throw new Error("insert failed");
    await recordActivity(tx, {
      actor,
      type: "profile_rule.created",
      data: { ruleId: rule.id, profile: profile.name, label: rule.label, riskLevel: rule.riskLevel },
    });
    return (await listProfileRules(tx)).find((r) => r.id === rule.id) as ProfileRuleDto;
  });
}

export async function updateProfileRule(
  db: Db,
  actor: string,
  id: string,
  input: UpdateProfileRuleInput,
): Promise<ProfileRuleDto> {
  const rule = await getRuleById(db, id);
  const set: Partial<typeof agentProfileRules.$inferInsert> = {};
  if (input.profile !== undefined) set.profileId = (await getAgentProfileByName(db, input.profile)).id;
  if (input.appKey !== undefined) set.appId = input.appKey ? (await getAppByKey(db, input.appKey)).id : null;
  if (input.position !== undefined) set.position = input.position;
  if (input.label !== undefined) set.label = input.label;
  if (input.riskLevel !== undefined) set.riskLevel = input.riskLevel;
  return db.transaction(async (tx) => {
    await tx.update(agentProfileRules).set(set).where(eq(agentProfileRules.id, rule.id));
    await recordActivity(tx, { actor, type: "profile_rule.updated", data: { ruleId: id, changes: input } });
    return (await listProfileRules(tx)).find((r) => r.id === id) as ProfileRuleDto;
  });
}

export async function deleteProfileRule(db: Db, actor: string, id: string): Promise<{ deleted: true }> {
  const rule = await getRuleById(db, id);
  await db.transaction(async (tx) => {
    await tx.delete(agentProfileRules).where(eq(agentProfileRules.id, rule.id));
    await recordActivity(tx, { actor, type: "profile_rule.deleted", data: { ruleId: id } });
  });
  return { deleted: true };
}

// ---------- resolution (used by claim) ----------

/** Resolve the profile the issue runs with: configured profiles/rules first, built-ins as fallback. */
export async function resolveProfileForIssue(
  db: Db | Tx,
  facts: ProfileRoutingFacts,
): Promise<ResolvedAgentProfile> {
  const profiles: AgentProfileSpec[] = (await db.select().from(agentProfiles)).map((p) => ({
    name: p.name,
    model: p.model,
    maxAgentMinutes: p.maxAgentMinutes,
    reviewerModel: p.reviewerModel,
    extraDisallowedTools: p.extraDisallowedTools,
    active: p.active,
  }));
  const rules: ProfileRuleSpec[] = (await listProfileRules(db)).map((r) => ({
    label: r.label,
    riskLevel: r.riskLevel,
    appKey: r.appKey,
    profile: r.profile,
  }));
  return resolveAgentProfile(facts, profiles, rules);
}
