import { type Db, type Document, type DocumentRevision, documentRevisions, documents } from "@pm/db";
import type {
  CreateDocumentInput,
  ListDocumentsQuery,
  UpdateDocumentInput,
  UpsertDocumentInput,
} from "@pm/shared";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { ApiError, conflict, notFound } from "../errors";
import { recordActivity } from "./activity";
import { getAppByKey } from "./apps";

export type DocumentDto = Document & { appKey: string };

function toDto(doc: Document, appKey: string): DocumentDto {
  return { ...doc, appKey };
}

export async function listDocuments(db: Db, appKey: string, q: ListDocumentsQuery): Promise<DocumentDto[]> {
  const app = await getAppByKey(db, appKey);
  const where = [eq(documents.appId, app.id)];
  if (q.kind) where.push(eq(documents.kind, q.kind));
  if (q.status) where.push(eq(documents.status, q.status));
  if (q.tag) where.push(sql`${q.tag} = any(${documents.tags})`);
  if (q.q) {
    const pattern = `%${q.q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    const match = or(
      ilike(documents.slug, pattern),
      ilike(documents.title, pattern),
      ilike(documents.body, pattern),
    );
    if (match) where.push(match);
  }
  const rows = await db
    .select()
    .from(documents)
    .where(and(...where))
    .orderBy(desc(documents.updatedAt), desc(documents.createdAt))
    .limit(q.limit);
  return rows.map((d) => toDto(d, app.key));
}

export async function getDocument(db: Db, appKey: string, slug: string): Promise<DocumentDto> {
  const app = await getAppByKey(db, appKey);
  const [doc] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.appId, app.id), eq(documents.slug, slug)))
    .limit(1);
  if (!doc) throw notFound(`Document ${appKey}/${slug}`);
  return toDto(doc, app.key);
}

export async function createDocument(
  db: Db,
  actor: string,
  appKey: string,
  input: CreateDocumentInput,
): Promise<DocumentDto> {
  // Only the owner (a user: principal) may accept a document; agents and runners cannot.
  if (input.status === "accepted" && !actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", `Only the owner can set document status to accepted`);
  }

  const app = await getAppByKey(db, appKey);
  const existing = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.appId, app.id), eq(documents.slug, input.slug)))
    .limit(1);
  if (existing.length) throw conflict(`Document ${appKey}/${input.slug} already exists`);
  return db.transaction(async (tx) => {
    const [doc] = await tx
      .insert(documents)
      .values({ ...input, appId: app.id, updatedBy: actor })
      .returning();
    if (!doc) throw new Error("insert failed");
    await recordActivity(tx, {
      actor,
      type: "document.created",
      appId: app.id,
      data: { slug: doc.slug, kind: doc.kind, title: doc.title },
    });
    return toDto(doc, app.key);
  });
}

/**
 * Update a document. The previous title/body/author are kept as a revision.
 * A patch that changes nothing is a no-op (no revision, no activity).
 */
export async function updateDocument(
  db: Db,
  actor: string,
  appKey: string,
  slug: string,
  input: UpdateDocumentInput,
): Promise<DocumentDto> {
  const current = await getDocument(db, appKey, slug);

  // Only the owner (a user: principal) may modify an already-accepted doc.
  if (current.status === "accepted" && !actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", `Only the owner can modify accepted documents`);
  }

  // Only the owner (a user: principal) may accept a document; agents and runners cannot.
  if (input.status === "accepted" && !actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", `Only the owner can set document status to accepted`);
  }

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    const before = current[k as keyof Document];
    if (JSON.stringify(before) !== JSON.stringify(v)) changes[k] = { from: before, to: v };
  }
  if (Object.keys(changes).length === 0) return current;

  return db.transaction(async (tx) => {
    await tx.insert(documentRevisions).values({
      documentId: current.id,
      title: current.title,
      body: current.body,
      author: current.updatedBy,
    });
    const [updated] = await tx
      .update(documents)
      .set({ ...input, updatedBy: actor })
      .where(eq(documents.id, current.id))
      .returning();
    if (!updated) throw notFound(`Document ${appKey}/${slug}`);
    await recordActivity(tx, {
      actor,
      type: "document.updated",
      appId: current.appId,
      data: {
        slug: current.slug,
        changes: Object.fromEntries(
          // bodies can be large; record which fields changed, not full contents
          Object.entries(changes).map(([k, v]) => (k === "body" ? [k, "changed"] : [k, v])),
        ),
      },
    });
    return toDto(updated, current.appKey);
  });
}

/**
 * Create the document if the slug is new, otherwise update it (keeping a revision).
 * kind/status/tags left undefined are defaulted on create and untouched on update.
 */
export async function upsertDocument(
  db: Db,
  actor: string,
  appKey: string,
  input: UpsertDocumentInput,
): Promise<{ document: DocumentDto; created: boolean }> {
  // Only the owner (a user: principal) may accept a document; agents and runners cannot.
  if (input.status === "accepted" && !actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", `Only the owner can set document status to accepted`);
  }

  const app = await getAppByKey(db, appKey); // 404 for unknown app regardless of branch
  const existing = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.appId, app.id), eq(documents.slug, input.slug)))
    .limit(1);
  if (existing.length) {
    const { slug, ...fields } = input;
    return { document: await updateDocument(db, actor, appKey, slug, fields), created: false };
  }
  const document = await createDocument(db, actor, appKey, {
    ...input,
    kind: input.kind ?? "note",
    status: input.status ?? "draft",
    tags: input.tags ?? [],
  });
  return { document, created: true };
}

/** Previous versions of a document, newest first (the current version lives on the document itself). */
export async function listRevisions(db: Db, appKey: string, slug: string): Promise<DocumentRevision[]> {
  const doc = await getDocument(db, appKey, slug);
  return db
    .select()
    .from(documentRevisions)
    .where(eq(documentRevisions.documentId, doc.id))
    .orderBy(desc(documentRevisions.id));
}
