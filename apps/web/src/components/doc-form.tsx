"use client";

import { DOC_KINDS, DOC_STATUSES } from "@pm/shared";
import Link from "next/link";
import { useActionState } from "react";
import type { FormState } from "@/lib/doc-form";

export interface DocFormDefaults {
  title?: string;
  slug?: string;
  body?: string | null;
  kind?: string;
  status?: string;
  tags?: string[];
}

const input =
  "w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500";

export function DocForm({
  action,
  defaults = {},
  submitLabel,
  cancelHref,
  mode = "create",
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  defaults?: DocFormDefaults;
  submitLabel: string;
  cancelHref: string;
  mode?: "create" | "update";
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = (k: keyof DocFormDefaults, fallback: string) =>
    state.values?.[k] ??
    (Array.isArray(defaults[k]) ? (defaults[k] as string[]).join(", ") : String(defaults[k] ?? fallback));
  const err = (k: string) =>
    state.errors?.[k] ? (
      <p className="mt-1 text-xs text-red-400" role="alert" data-testid={`error-${k}`}>
        {state.errors[k]}
      </p>
    ) : null;

  return (
    <form action={formAction} className="space-y-5" noValidate>
      {state.formError ? (
        <p className="rounded-md bg-red-950 px-3 py-2 text-sm text-red-300" role="alert">
          {state.formError}
        </p>
      ) : null}

      <label className="block">
        <span className="mb-1 block text-xs text-neutral-400">Title</span>
        <input name="title" defaultValue={v("title", "")} className={input} />
        {err("title")}
      </label>

      {mode === "create" && (
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Slug</span>
          <input name="slug" defaultValue={v("slug", "")} placeholder="e.g., north-star" className={input} />
          {err("slug")}
        </label>
      )}

      <label className="block">
        <span className="mb-1 block text-xs text-neutral-400">Content (markdown)</span>
        <textarea name="body" defaultValue={v("body", "")} rows={10} className={input} />
        {err("body")}
      </label>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Kind</span>
          <select name="kind" defaultValue={v("kind", "note")} className={input}>
            {DOC_KINDS.map((k) => (
              <option key={k} value={k}>
                {k.replace(/_/g, " ")}
              </option>
            ))}
          </select>
          {err("kind")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Status</span>
          <select name="status" defaultValue={v("status", "draft")} className={input}>
            {DOC_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          {err("status")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Tags (comma-separated)</span>
          <input
            name="tags"
            defaultValue={v("tags", "")}
            placeholder="e.g., vision, goals"
            className={input}
          />
          {err("tags")}
        </label>
      </div>

      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending}
          className="rounded-md border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm font-medium text-neutral-100 hover:bg-neutral-700 disabled:opacity-50"
        >
          {submitLabel}
        </button>
        <Link
          href={cancelHref}
          className="rounded-md border border-neutral-800 px-3 py-2 text-sm text-neutral-400 hover:text-neutral-100"
        >
          Cancel
        </Link>
      </div>
    </form>
  );
}
