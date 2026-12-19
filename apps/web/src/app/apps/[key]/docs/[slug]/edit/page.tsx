import { ApiError, type DocumentDto, getDocument } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { updateDocAction } from "@/app/actions/documents";
import { getOwnerLogin } from "@/auth";
import { DocForm } from "@/components/doc-form";

export const dynamic = "force-dynamic";

export default async function EditDocPage({ params }: { params: Promise<{ key: string; slug: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key, slug } = await params;
  const db = getDb();

  let doc: DocumentDto;
  try {
    doc = await getDocument(db, key, slug);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <div className="mb-6">
        <Link href={`/apps/${key}/docs/${slug}`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Back
        </Link>
      </div>
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">Edit {doc.title}</h1>
      <DocForm
        action={(prev, fd) => updateDocAction(key, slug, prev, fd)}
        defaults={{
          title: doc.title,
          body: doc.body,
          kind: doc.kind,
          status: doc.status,
          tags: doc.tags,
        }}
        submitLabel="Save changes"
        cancelHref={`/apps/${key}/docs/${slug}`}
        mode="update"
      />
    </main>
  );
}
