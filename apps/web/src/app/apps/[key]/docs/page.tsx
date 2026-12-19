import { ApiError, type DocumentDto, listDocuments } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export const dynamic = "force-dynamic";

export default async function DocsPage({ params }: { params: Promise<{ key: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key } = await params;
  const db = getDb();

  let docs: DocumentDto[];
  try {
    docs = await listDocuments(db, key, { limit: 100 });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  const northStar = docs.find((d) => d.kind === "north_star");
  const others = docs.filter((d) => d.kind !== "north_star").sort((a, b) => a.kind.localeCompare(b.kind));

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-2">
        <Link href={`/apps/${key}`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← {key}
        </Link>
      </div>
      <header className="mb-6 flex items-baseline gap-3">
        <h1 className="text-xl font-semibold text-neutral-100">Docs</h1>
        <Link
          href={`/apps/${key}/docs/new`}
          className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
        >
          New doc
        </Link>
      </header>

      <div className="space-y-6">
        {northStar && (
          <section>
            <h2 className="mb-3 text-sm font-semibold text-neutral-200">North Star</h2>
            <div className="rounded-md border border-neutral-800 p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/apps/${key}/docs/${northStar.slug}`}
                    className="block text-sm font-medium text-blue-400 hover:underline"
                  >
                    {northStar.title}
                  </Link>
                  <p className="mt-1 text-xs text-neutral-500">{northStar.slug}</p>
                </div>
                <span className="inline-block rounded bg-neutral-800 px-2 py-1 text-xs text-neutral-400">
                  {northStar.status}
                </span>
              </div>
            </div>
          </section>
        )}

        {others.length > 0 && (
          <section>
            <h2 className="mb-3 text-sm font-semibold text-neutral-200">Documents</h2>
            <div className="space-y-2">
              {others.map((doc) => (
                <div key={doc.slug} className="rounded-md border border-neutral-800 p-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <Link
                        href={`/apps/${key}/docs/${doc.slug}`}
                        className="block text-sm font-medium text-blue-400 hover:underline"
                      >
                        {doc.title}
                      </Link>
                      <p className="mt-1 flex gap-2 text-xs text-neutral-500">
                        <span>{doc.slug}</span>
                        <span>·</span>
                        <span>{doc.kind.replace(/_/g, " ")}</span>
                      </p>
                    </div>
                    <span className="inline-block rounded bg-neutral-800 px-2 py-1 text-xs text-neutral-400">
                      {doc.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {docs.length === 0 && (
          <div className="rounded-md border border-dashed border-neutral-700 p-8 text-center">
            <p className="text-sm text-neutral-400">No documents yet</p>
            <Link
              href={`/apps/${key}/docs/new`}
              className="mt-3 inline-block rounded-md border border-neutral-800 px-3 py-2 text-xs text-neutral-300 hover:bg-neutral-900"
            >
              Create the first doc
            </Link>
          </div>
        )}
      </div>
    </main>
  );
}
