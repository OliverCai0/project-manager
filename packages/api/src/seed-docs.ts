/**
 * One-time import of docs/product/*.md into the documents table:
 * vision.md → north_star, roadmap.md → spec, decisions/*.md → adr.
 * Idempotent: unchanged files are no-ops (no duplicate docs, no extra revisions).
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Db } from "@pm/db";
import type { DocKind, UpsertDocumentInput } from "@pm/shared";
import { upsertDocument } from "./services/documents";

/** Title = first markdown H1, falling back to the slug. */
function titleFrom(markdown: string, fallback: string): string {
  const h1 = markdown.match(/^#\s+(.+)$/m);
  return h1?.[1]?.trim() || fallback;
}

function slugFrom(file: string): string {
  return basename(file, ".md")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function docFrom(path: string, kind: DocKind): UpsertDocumentInput {
  const body = readFileSync(path, "utf8");
  const slug = slugFrom(path);
  return { slug, title: titleFrom(body, slug), kind, body, status: "accepted", tags: ["product"] };
}

/** Collect the product docs to import from `docsDir` (a docs/product directory). */
export function collectProductDocs(docsDir: string): UpsertDocumentInput[] {
  const docs: UpsertDocumentInput[] = [
    docFrom(join(docsDir, "vision.md"), "north_star"),
    docFrom(join(docsDir, "roadmap.md"), "spec"),
  ];
  const decisionsDir = join(docsDir, "decisions");
  for (const file of readdirSync(decisionsDir)
    .filter((f) => f.endsWith(".md"))
    .sort()) {
    docs.push(docFrom(join(decisionsDir, file), "adr"));
  }
  return docs;
}

export async function seedProductDocs(
  db: Db,
  actor: string,
  appKey: string,
  docsDir: string,
): Promise<{ slug: string; created: boolean }[]> {
  const results: { slug: string; created: boolean }[] = [];
  for (const input of collectProductDocs(docsDir)) {
    const { created } = await upsertDocument(db, actor, appKey, input);
    results.push({ slug: input.slug, created });
  }
  return results;
}
