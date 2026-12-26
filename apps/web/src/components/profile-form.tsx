"use client";

import Link from "next/link";
import { useActionState } from "react";
import type { FormState } from "@/lib/profile-form";

export interface ProfileFormDefaults {
  name?: string;
  model?: string;
  maxAgentMinutes?: number;
  reviewerModel?: string | null;
  extraDisallowedTools?: string[];
  active?: boolean;
}

const input =
  "w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500";

export function ProfileForm({
  action,
  defaults = {},
  submitLabel,
  cancelHref,
  mode = "create",
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  defaults?: ProfileFormDefaults;
  submitLabel: string;
  cancelHref: string;
  mode?: "create" | "update";
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = (k: keyof ProfileFormDefaults, fallback: string) =>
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

      {mode === "create" ? (
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Name</span>
          <input name="name" defaultValue={v("name", "")} placeholder="e.g., fast-docs" className={input} />
          {err("name")}
        </label>
      ) : null}

      {/* Help text and errors sit outside the <label> so its accessible name is exactly "Model". */}
      <div>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Model</span>
          <input
            name="model"
            defaultValue={v("model", "")}
            placeholder="e.g., sonnet, haiku, opus"
            aria-describedby="profile-model-help"
            className={input}
          />
        </label>
        <p id="profile-model-help" className="mt-1 text-xs text-neutral-500">
          Passed to `claude --model`.
        </p>
        {err("model")}
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Max agent minutes</span>
          <input
            name="maxAgentMinutes"
            type="number"
            min={1}
            max={24 * 60}
            defaultValue={v("maxAgentMinutes", "60")}
            className={input}
          />
          {err("maxAgentMinutes")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Reviewer model (optional)</span>
          <input
            name="reviewerModel"
            defaultValue={v("reviewerModel", "")}
            placeholder="defaults to the runner's default"
            className={input}
          />
          {err("reviewerModel")}
        </label>
      </div>

      <label className="block">
        <span className="mb-1 block text-xs text-neutral-400">Extra disallowed tools (comma-separated)</span>
        <input
          name="extraDisallowedTools"
          defaultValue={v("extraDisallowedTools", "")}
          placeholder="e.g., WebFetch, Bash(rm:*)"
          className={input}
        />
        {err("extraDisallowedTools")}
      </label>

      <label className="flex items-center gap-2 text-sm text-neutral-300">
        <input
          type="checkbox"
          name="active"
          value="true"
          defaultChecked={state.values?.active ? state.values.active === "true" : defaults.active !== false}
          className="h-4 w-4 rounded border-neutral-700 bg-neutral-900"
        />
        <input type="hidden" name="active" value="false" />
        Active
      </label>
      {err("active")}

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
