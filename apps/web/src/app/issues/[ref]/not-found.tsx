import Link from "next/link";

export default function IssueNotFound() {
  return (
    <main className="mx-auto max-w-xl px-6 py-24 text-center">
      <h1 className="mb-2 text-xl font-semibold text-neutral-100">Issue not found</h1>
      <p className="mb-6 text-sm text-neutral-400">It may have been deleted, or the reference is wrong.</p>
      <Link href="/" className="text-sm text-sky-300 hover:underline">
        ← Back to all issues
      </Link>
    </main>
  );
}
