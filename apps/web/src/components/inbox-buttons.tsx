"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

type Result = { error?: string };

/**
 * One-tap inbox buttons (PM-67). Each wraps an existing owner-checked server action and refreshes
 * the inbox afterwards; errors are shown inline.
 */
export function InboxButton({
  label,
  run,
  tone = "neutral",
}: {
  label: string;
  run: () => Promise<Result | undefined | void>;
  tone?: "neutral" | "good" | "bad";
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const toneClass =
    tone === "good"
      ? "border-emerald-900 text-emerald-300 hover:bg-emerald-950"
      : tone === "bad"
        ? "border-red-900 text-red-300 hover:bg-red-950"
        : "border-neutral-800 text-neutral-300 hover:bg-neutral-900";
  return (
    <span className="inline-flex flex-col">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const r = await run();
            if (r && "error" in r && r.error) setError(r.error);
            router.refresh();
          })
        }
        className={`min-h-11 rounded-md border px-3 py-1.5 text-xs disabled:opacity-50 sm:min-h-0 ${toneClass}`}
      >
        {pending ? "…" : label}
      </button>
      {error ? (
        <span role="alert" className="mt-1 text-xs text-red-400">
          {error}
        </span>
      ) : null}
    </span>
  );
}
