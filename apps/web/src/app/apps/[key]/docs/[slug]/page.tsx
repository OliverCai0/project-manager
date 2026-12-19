import { ApiError, type DocumentDto, getDocument, listRevisions } from "@pm/api";
import { type DocumentRevision, getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { Markdown } from "@/components/markdown";

export const dynamic = "force-dynamic";

export default async function DocPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string; slug: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key, slug } = await params;
  const sp = await searchParams;
  const db = getDb();
  const _showRevisions = sp.revisions === "1";

  let doc: DocumentDto;
  let revisions: DocumentRevision[];
  try {
    doc = await getDocument(db, key, slug);
    revisions = await listRevisions(db, key, slug);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  return (
    <main className="mx-auto max-w-4xl px-6 py-10">
      <div className="mb-4 flex items-baseline gap-2">
        <Link href={`/apps/${key}/docs`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← All docs
        </Link>
      </div>

      <header className="mb-6 flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold text-neutral-100">{doc.title}</h1>
          <div className="mt-2 flex gap-3 text-xs text-neutral-500">
            <span className="font-mono">{doc.slug}</span>
            <span>·</span>
            <span>{doc.kind.replace(/_/g, " ")}</span>
            <span>·</span>
            <span className="rounded bg-neutral-800 px-1.5 py-0.5">{doc.status}</span>
            {doc.tags.length > 0 && (
              <>
                <span>·</span>
                <span>{doc.tags.join(", ")}</span>
              </>
            )}
          </div>
          <p className="mt-2 text-xs text-neutral-500">
            Last edited by <span className="font-mono">{doc.updatedBy}</span>
          </p>
        </div>
        <Link
          href={`/apps/${key}/docs/${slug}/edit`}
          className="whitespace-nowrap rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
        >
          Edit
        </Link>
      </header>

      <div className="mb-8 space-y-6">
        <div className="rounded-md border border-neutral-800 p-6">
          <Markdown>{doc.body}</Markdown>
        </div>
      </div>

      {revisions.length > 0 && (
        <section className="mt-12 border-t border-neutral-800 pt-8">
          <div className="mb-4 flex items-center gap-2">
            <h2 className="text-lg font-semibold text-neutral-200">Revision history</h2>
            <span className="text-xs text-neutral-500">({revisions.length} versions)</span>
          </div>
          <div className="space-y-3">
            {revisions.map((rev, i) => (
              <div key={rev.id} className="rounded-md border border-neutral-800 p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-neutral-200">{rev.title}</p>
                    <p className="mt-1 text-xs text-neutral-500">
                      Version {revisions.length - i} · by <span className="font-mono">{rev.author}</span>
                    </p>
                  </div>
                  <time className="whitespace-nowrap text-xs text-neutral-500">
                    {new Date(rev.createdAt).toLocaleDateString()}
                  </time>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
