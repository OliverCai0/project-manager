import { activity, type Db } from "@pm/db";
import { asc, eq } from "drizzle-orm";

type Tx = Pick<Db, "insert">;

export async function recordActivity(
  db: Tx,
  entry: { actor: string; type: string; appId?: string; issueId?: string; data?: Record<string, unknown> },
) {
  await db.insert(activity).values({
    actor: entry.actor,
    type: entry.type,
    appId: entry.appId,
    issueId: entry.issueId,
    data: entry.data ?? {},
  });
}

export async function listIssueActivity(db: Db, issueId: string, limit = 200) {
  return db
    .select()
    .from(activity)
    .where(eq(activity.issueId, issueId))
    .orderBy(asc(activity.id))
    .limit(limit);
}
