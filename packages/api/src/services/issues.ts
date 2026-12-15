import { apps, comments, type Db, type Issue, issueDependencies, issues } from "@pm/db";
import {
  type CreateCommentInput,
  type CreateIssueInput,
  formatIssueRef,
  type ListIssuesQuery,
  parseIssueRef,
  type UpdateIssueInput,
} from "@pm/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { ApiError, badRequest, conflict, notFound } from "../errors";
import { recordActivity } from "./activity";
import { getAppByKey } from "./apps";

export type IssueDto = Issue & { ref: string; appKey: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toDto(issue: Issue, appKey: string): IssueDto {
  return { ...issue, appKey, ref: formatIssueRef(appKey, issue.number) };
}

/** Resolve "PM-12" or a UUID to an issue. */
export async function resolveIssue(db: Db, ref: string): Promise<IssueDto> {
  let rows: { issue: Issue; appKey: string }[];
  const parsed = parseIssueRef(ref);
  if (parsed) {
    rows = await db
      .select({ issue: issues, appKey: apps.key })
      .from(issues)
      .innerJoin(apps, eq(apps.id, issues.appId))
      .where(and(eq(apps.key, parsed.appKey), eq(issues.number, parsed.number)))
      .limit(1);
  } else if (UUID_RE.test(ref)) {
    rows = await db
      .select({ issue: issues, appKey: apps.key })
      .from(issues)
      .innerJoin(apps, eq(apps.id, issues.appId))
      .where(eq(issues.id, ref))
      .limit(1);
  } else {
    throw badRequest(`Invalid issue reference: ${ref}`);
  }
  const row = rows[0];
  if (!row) throw notFound(`Issue ${ref}`);
  return toDto(row.issue, row.appKey);
}

export async function listIssues(db: Db, appKey: string, q: ListIssuesQuery): Promise<IssueDto[]> {
  const app = await getAppByKey(db, appKey);
  const where = [eq(issues.appId, app.id)];
  if (q.state?.length) where.push(inArray(issues.state, q.state));
  if (q.priority !== undefined) where.push(eq(issues.priority, q.priority));
  if (q.risk) where.push(eq(issues.riskLevel, q.risk));
  // AND semantics: the issue must carry every requested label
  for (const label of q.label ?? []) where.push(sql`${issues.labels} @> array[${label}]::text[]`);
  if (q.assignee) where.push(eq(issues.assignee, q.assignee));
  if (q.parent) {
    const parentRef = q.parent;
    const parent = await resolveIssue(db, parentRef).catch((err) => {
      if (err instanceof ApiError && (err.status === 404 || err.status === 400)) {
        throw badRequest(`Parent issue ${parentRef} not found`);
      }
      throw err;
    });
    where.push(eq(issues.parentId, parent.id));
  }

  // priority 0 = "none" sorts last; then urgent(1) → low(4); then newest first
  const defaultOrder = [
    sql`case when ${issues.priority} = 0 then 5 else ${issues.priority} end`,
    desc(issues.number),
  ];
  let order = defaultOrder;
  if (q.q) {
    const tsQuery = sql`plainto_tsquery('english', ${q.q})`;
    const document = sql`to_tsvector('english', ${issues.title} || ' ' || coalesce(${issues.description}, '') || ' ' || coalesce(${issues.acceptanceCriteria}, ''))`;
    where.push(sql`${document} @@ ${tsQuery}`);
    // title matches first, then lexeme rank, then the default ordering
    order = [
      sql`(to_tsvector('english', ${issues.title}) @@ ${tsQuery}) desc`,
      sql`ts_rank(${document}, ${tsQuery}) desc`,
      ...defaultOrder,
    ];
  }

  const rows = await db
    .select()
    .from(issues)
    .where(and(...where))
    .orderBy(...order)
    .limit(q.limit);
  return rows.map((i) => toDto(i, app.key));
}

/**
 * Issues an agent can start now: state `todo`, unassigned (or assigned to `assignee`),
 * and every blocking dependency is `done` or `cancelled`. Ordered by priority then age.
 */
export async function listReadyIssues(
  db: Db,
  appKey: string,
  opts: { assignee?: string; limit?: number } = {},
): Promise<IssueDto[]> {
  const app = await getAppByKey(db, appKey);
  const assigneeCond = opts.assignee
    ? sql`(${issues.assignee} is null or ${issues.assignee} = ${opts.assignee})`
    : sql`${issues.assignee} is null`;
  const rows = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.appId, app.id),
        eq(issues.state, "todo"),
        assigneeCond,
        sql`not exists (
          select 1 from issue_dependencies d
          join issues b on b.id = d.blocked_by_id
          where d.issue_id = ${issues.id} and b.state not in ('done', 'cancelled')
        )`,
      ),
    )
    .orderBy(sql`case when ${issues.priority} = 0 then 5 else ${issues.priority} end`, asc(issues.number))
    .limit(opts.limit ?? 20);
  return rows.map((i) => toDto(i, app.key));
}

async function resolveParentId(db: Db, appId: string, parentRef: string | null | undefined, selfId?: string) {
  if (parentRef === undefined) return undefined;
  if (parentRef === null) return null;
  const parent = await resolveIssue(db, parentRef).catch((err) => {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) {
      throw badRequest(`Parent issue ${parentRef} not found`);
    }
    throw err;
  });
  if (parent.appId !== appId) throw badRequest("Parent issue must belong to the same app");
  if (parent.id === selfId) throw badRequest("An issue cannot be its own parent");
  return parent.id;
}

export async function createIssue(
  db: Db,
  actor: string,
  appKey: string,
  input: CreateIssueInput,
): Promise<IssueDto> {
  const app = await getAppByKey(db, appKey);
  const parentId = await resolveParentId(db, app.id, input.parentRef);
  const { parentRef: _parentRef, ...fields } = input;
  return db.transaction(async (tx) => {
    const [counter] = await tx
      .update(apps)
      .set({ issueCounter: sql`${apps.issueCounter} + 1` })
      .where(eq(apps.id, app.id))
      .returning({ n: apps.issueCounter });
    if (!counter) throw notFound(`App ${appKey}`);
    const [issue] = await tx
      .insert(issues)
      .values({ ...fields, appId: app.id, number: counter.n, parentId, createdBy: actor })
      .returning();
    if (!issue) throw new Error("insert failed");
    await recordActivity(tx, {
      actor,
      type: "issue.created",
      appId: app.id,
      issueId: issue.id,
      data: { ref: formatIssueRef(app.key, issue.number), title: issue.title },
    });
    return toDto(issue, app.key);
  });
}

export async function updateIssue(
  db: Db,
  actor: string,
  ref: string,
  input: UpdateIssueInput,
): Promise<IssueDto> {
  const current = await resolveIssue(db, ref);
  const { parentRef, ...fields } = input;
  const parentId = await resolveParentId(db, current.appId, parentRef, current.id);
  const patch = { ...fields, ...(parentId !== undefined ? { parentId } : {}) };

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(patch)) {
    const before = current[k as keyof Issue];
    if (JSON.stringify(before) !== JSON.stringify(v)) changes[k] = { from: before, to: v };
  }
  if (Object.keys(changes).length === 0) return current;

  return db.transaction(async (tx) => {
    const [updated] = await tx.update(issues).set(patch).where(eq(issues.id, current.id)).returning();
    if (!updated) throw notFound(`Issue ${ref}`);
    await recordActivity(tx, {
      actor,
      type: changes.state ? "issue.state_changed" : "issue.updated",
      appId: current.appId,
      issueId: current.id,
      data: { changes },
    });
    return toDto(updated, current.appKey);
  });
}

/** Direct children of an issue (sub-issues), ordered by number. */
export async function listSubIssues(db: Db, ref: string): Promise<IssueDto[]> {
  const parent = await resolveIssue(db, ref);
  const rows = await db
    .select()
    .from(issues)
    .where(eq(issues.parentId, parent.id))
    .orderBy(asc(issues.number));
  return rows.map((i) => toDto(i, parent.appKey));
}

/** Issues that `ref` blocks (reverse of listDependencies). */
export async function listBlocking(db: Db, ref: string): Promise<IssueDto[]> {
  const issue = await resolveIssue(db, ref);
  const rows = await db
    .select({ issue: issues, appKey: apps.key })
    .from(issueDependencies)
    .innerJoin(issues, eq(issues.id, issueDependencies.issueId))
    .innerJoin(apps, eq(apps.id, issues.appId))
    .where(eq(issueDependencies.blockedById, issue.id));
  return rows.map((r) => toDto(r.issue, r.appKey));
}

// ---------- comments ----------

export async function addComment(db: Db, actor: string, ref: string, input: CreateCommentInput) {
  const issue = await resolveIssue(db, ref);
  return db.transaction(async (tx) => {
    const [comment] = await tx
      .insert(comments)
      .values({ issueId: issue.id, author: actor, body: input.body })
      .returning();
    if (!comment) throw new Error("insert failed");
    await recordActivity(tx, {
      actor,
      type: "comment.created",
      appId: issue.appId,
      issueId: issue.id,
      data: { commentId: comment.id },
    });
    return comment;
  });
}

export async function listComments(db: Db, ref: string) {
  const issue = await resolveIssue(db, ref);
  return db.select().from(comments).where(eq(comments.issueId, issue.id)).orderBy(asc(comments.createdAt));
}

// ---------- dependencies ----------

/** Would adding edge (issue → blockedBy) create a cycle? i.e. does blockedBy (transitively) depend on issue? */
async function createsCycle(db: Db, issueId: string, blockedById: string): Promise<boolean> {
  const res = await db.execute(sql`
    with recursive deps(id) as (
      select ${blockedById}::uuid
      union
      select d.blocked_by_id from issue_dependencies d join deps on d.issue_id = deps.id
    )
    select 1 as hit from deps where id = ${issueId}::uuid limit 1
  `);
  const rows = (res as unknown as { rows?: unknown[] }).rows ?? (res as unknown as unknown[]);
  return rows.length > 0;
}

export async function addDependency(db: Db, actor: string, ref: string, blockedByRef: string) {
  const issue = await resolveIssue(db, ref);
  const blocker = await resolveIssue(db, blockedByRef);
  if (issue.id === blocker.id) throw badRequest("An issue cannot block itself");
  if (await createsCycle(db, issue.id, blocker.id)) throw conflict("Dependency would create a cycle");
  await db.transaction(async (tx) => {
    await tx
      .insert(issueDependencies)
      .values({ issueId: issue.id, blockedById: blocker.id })
      .onConflictDoNothing();
    await recordActivity(tx, {
      actor,
      type: "dependency.added",
      appId: issue.appId,
      issueId: issue.id,
      data: { blockedBy: blocker.ref },
    });
  });
  return listDependencies(db, ref);
}

export async function removeDependency(db: Db, actor: string, ref: string, blockedByRef: string) {
  const issue = await resolveIssue(db, ref);
  const blocker = await resolveIssue(db, blockedByRef);
  await db.transaction(async (tx) => {
    await tx
      .delete(issueDependencies)
      .where(and(eq(issueDependencies.issueId, issue.id), eq(issueDependencies.blockedById, blocker.id)));
    await recordActivity(tx, {
      actor,
      type: "dependency.removed",
      appId: issue.appId,
      issueId: issue.id,
      data: { blockedBy: blocker.ref },
    });
  });
  return listDependencies(db, ref);
}

export async function listDependencies(db: Db, ref: string) {
  const issue = await resolveIssue(db, ref);
  const rows = await db
    .select({ issue: issues, appKey: apps.key })
    .from(issueDependencies)
    .innerJoin(issues, eq(issues.id, issueDependencies.blockedById))
    .innerJoin(apps, eq(apps.id, issues.appId))
    .where(eq(issueDependencies.issueId, issue.id));
  return { blockedBy: rows.map((r) => toDto(r.issue, r.appKey)) };
}
