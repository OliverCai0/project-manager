import Link from "next/link";
import { redirect } from "next/navigation";
import { createDocAction } from "@/app/actions/documents";
import { getOwnerLogin } from "@/auth";
import { DocForm } from "@/components/doc-form";

export default async function NewDocPage({ params }: { params: Promise<{ key: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key } = await params;

  return (
    <main className="mx-auto max-w-3xl px-6 py-10">
      <div className="mb-6">
        <Link href={`/apps/${key}/docs`} className="text-sm text-neutral-400 hover:text-neutral-100">
          ← All docs
        </Link>
      </div>
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">Create a document</h1>
      <DocForm
        action={(prev, fd) => createDocAction(key, prev, fd)}
        submitLabel="Create document"
        cancelHref={`/apps/${key}/docs`}
        mode="create"
      />
    </main>
  );
}
