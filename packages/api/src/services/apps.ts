import { type App, apps, type Db, issues } from "@pm/db";
import { type CreateAppInput, ISSUE_STATES, type IssueState, type UpdateAppInput } from "@pm/shared";
import { asc, count, eq } from "drizzle-orm";
import { conflict, notFound } from "../errors";
import { recordActivity } from "./activity";

export async function listApps(db: Db): Promise<App[]> {
  return db.select().from(apps).orderBy(asc(apps.key));
}

export async function getAppByKey(db: Db, key: string): Promise<App> {
  const [app] = await db.select().from(apps).where(eq(apps.key, key)).limit(1);
  if (!app) throw notFound(`App ${key}`);
  return app;
}

export async function countIssuesByState(db: Db, appId: string): Promise<Record<IssueState, number>> {
  const rows = await db
    .select({ state: issues.state, count: count() })
    .from(issues)
    .where(eq(issues.appId, appId))
    .groupBy(issues.state);
  const counts = Object.fromEntries(ISSUE_STATES.map((s) => [s, 0])) as Record<IssueState, number>;
  for (const row of rows) counts[row.state] = row.count;
  return counts;
}

export async function createApp(db: Db, actor: string, input: CreateAppInput): Promise<App> {
  const existing = await db.select({ id: apps.id }).from(apps).where(eq(apps.key, input.key)).limit(1);
  if (existing.length) throw conflict(`App key ${input.key} already exists`);
  return db.transaction(async (tx) => {
    const [app] = await tx.insert(apps).values(input).returning();
    if (!app) throw new Error("insert failed");
    await recordActivity(tx, { actor, type: "app.created", appId: app.id, data: { key: app.key } });
    return app;
  });
}

export async function updateApp(db: Db, actor: string, key: string, input: UpdateAppInput): Promise<App> {
  const app = await getAppByKey(db, key);
  return db.transaction(async (tx) => {
    const [updated] = await tx.update(apps).set(input).where(eq(apps.id, app.id)).returning();
    if (!updated) throw notFound(`App ${key}`);
    await recordActivity(tx, { actor, type: "app.updated", appId: app.id, data: { changes: input } });
    return updated;
  });
}
