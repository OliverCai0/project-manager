"use client";

import { useActionState, useEffect, useRef } from "react";
import type { FormState } from "@/lib/issue-form";

export function CommentForm({ action }: { action: (prev: FormState, fd: FormData) => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, {});
  const formRef = useRef<HTMLFormElement>(null);

  // Clear the textarea after a successful post (no errors, not pending).
  useEffect(() => {
    if (!pending && !state.errors && !state.formError) formRef.current?.reset();
  }, [pending, state]);

  return (
    <form ref={formRef} action={formAction} className="space-y-2" noValidate>
      <textarea
        name="body"
        aria-label="New comment"
        placeholder="Add a comment (markdown)…"
        rows={3}
        defaultValue={state.values?.body ?? ""}
        className="w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500"
      />
      {state.errors?.body ? (
        <p className="text-xs text-red-400" role="alert" data-testid="error-body">
          {state.errors.body}
        </p>
      ) : null}
      {state.formError ? (
        <p className="text-xs text-red-400" role="alert">
          {state.formError}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100 hover:bg-neutral-700 disabled:opacity-50 sm:min-h-0"
      >
        {pending ? "Posting…" : "Comment"}
      </button>
    </form>
  );
}
