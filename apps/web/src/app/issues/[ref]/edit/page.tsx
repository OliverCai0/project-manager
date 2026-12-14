import { ApiError, resolveIssue } from "@pm/api";
import { getDb } from "@pm/db";
import { notFound, redirect } from "next/navigation";
import { updateIssueAction } from "@/app/actions/issues";
import { getOwnerLogin } from "@/auth";
import { IssueForm } from "@/components/issue-form";

export const dynamic = "force-dynamic";

export default async function EditIssuePage({ params }: { params: Promise<{ ref: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const ref = decodeURIComponent((await params).ref);
  const db = getDb();
  const issue = await resolveIssue(db, ref).catch((err) => {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) notFound();
    throw err;
  });
  const parent = issue.parentId ? await resolveIssue(db, issue.parentId) : null;

  return (
    <main className="mx-auto max-w-3xl px-6 py-8">
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">
        Edit <span className="font-mono">{issue.ref}</span>
      </h1>
      <IssueForm
        action={updateIssueAction.bind(null, issue.ref)}
        defaults={{
          title: issue.title,
          description: issue.description,
          acceptanceCriteria: issue.acceptanceCriteria,
          state: issue.state,
          priority: issue.priority,
          riskLevel: issue.riskLevel,
          labels: issue.labels,
          assignee: issue.assignee,
          parentRef: parent?.ref ?? null,
        }}
        submitLabel="Save changes"
        cancelHref={`/issues/${issue.ref}`}
      />
    </main>
  );
}
