import { ApiError, getAppByKey } from "@pm/api";
import { getDb } from "@pm/db";
import { notFound, redirect } from "next/navigation";
import { createIssueAction } from "@/app/actions/issues";
import { getOwnerLogin } from "@/auth";
import { IssueForm } from "@/components/issue-form";

export const dynamic = "force-dynamic";

export default async function NewIssuePage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { key } = await params;
  // `?title=` prefill (e.g. from the command palette, PM-8).
  const rawTitle = (await searchParams).title;
  const title = (Array.isArray(rawTitle) ? rawTitle[0] : rawTitle)?.slice(0, 300) ?? "";
  const app = await getAppByKey(getDb(), key).catch((err) => {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  });

  return (
    <main className="mx-auto max-w-3xl px-6 py-8">
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">
        New issue in {app.name} <span className="font-mono text-sm text-neutral-500">{app.key}</span>
      </h1>
      <IssueForm
        action={createIssueAction.bind(null, app.key)}
        defaults={{ state: "todo", title }}
        submitLabel="Create issue"
        cancelHref="/"
      />
    </main>
  );
}
