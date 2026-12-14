"use client";

import { ISSUE_STATES, RISK_LEVELS } from "@pm/shared";
import Link from "next/link";
import { useActionState } from "react";
import type { FormState } from "@/lib/issue-form";
import { PRIORITY_LABEL } from "@/lib/ui";

export interface IssueFormDefaults {
  title?: string;
  description?: string | null;
  acceptanceCriteria?: string | null;
  state?: string;
  priority?: number;
  riskLevel?: string;
  labels?: string[];
  assignee?: string | null;
  parentRef?: string | null;
}

const input =
  "w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500";

export function IssueForm({
  action,
  defaults = {},
  submitLabel,
  cancelHref,
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  defaults?: IssueFormDefaults;
  submitLabel: string;
  cancelHref: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = (k: keyof IssueFormDefaults, fallback: string) =>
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

      <label className="block">
        <span className="mb-1 block text-xs text-neutral-400">Description (markdown)</span>
        <textarea name="description" defaultValue={v("description", "")} rows={6} className={input} />
        {err("description")}
      </label>

      <label className="block">
        <span className="mb-1 block text-xs text-neutral-400">
          Acceptance criteria (markdown, verifiable)
        </span>
        <textarea
          name="acceptanceCriteria"
          defaultValue={v("acceptanceCriteria", "")}
          rows={4}
          className={input}
        />
        {err("acceptanceCriteria")}
      </label>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">State</span>
          <select name="state" defaultValue={v("state", "backlog")} className={input}>
            {ISSUE_STATES.map((s) => (
              <option key={s} value={s}>
                {s.replace("_", " ")}
              </option>
            ))}
          </select>
          {err("state")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Priority</span>
          <select name="priority" defaultValue={v("priority", "0")} className={input}>
            {PRIORITY_LABEL.map((label, i) => (
              <option key={label} value={i}>
                {i === 0 ? "None" : label}
              </option>
            ))}
          </select>
          {err("priority")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Risk</span>
          <select name="riskLevel" defaultValue={v("riskLevel", "low")} className={input}>
            {RISK_LEVELS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          {err("riskLevel")}
        </label>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Labels (comma-separated)</span>
          <input name="labels" defaultValue={v("labels", "")} className={input} />
          {err("labels")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Assignee (e.g. agent:claude-code)</span>
          <input name="assignee" defaultValue={v("assignee", "")} className={input} />
          {err("assignee")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Parent (e.g. PM-1)</span>
          <input name="parentRef" defaultValue={v("parentRef", "")} className={input} />
          {err("parentRef")}
        </label>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-neutral-100 px-4 py-2 text-sm font-medium text-neutral-900 hover:bg-white disabled:opacity-50"
        >
          {pending ? "Saving…" : submitLabel}
        </button>
        <Link href={cancelHref} className="text-sm text-neutral-400 hover:text-neutral-100">
          Cancel
        </Link>
      </div>
    </form>
  );
}
