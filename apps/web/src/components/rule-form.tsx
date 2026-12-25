"use client";

import { RISK_LEVELS } from "@pm/shared";
import Link from "next/link";
import { useActionState } from "react";
import type { FormState } from "@/lib/rule-form";

export interface RuleFormDefaults {
  profile?: string;
  position?: number;
  label?: string | null;
  riskLevel?: string | null;
  appKey?: string | null;
}

const input =
  "w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500";

export function RuleForm({
  action,
  profileNames,
  defaults = {},
  submitLabel,
  cancelHref,
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  profileNames: string[];
  defaults?: RuleFormDefaults;
  submitLabel: string;
  cancelHref: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = (k: keyof RuleFormDefaults, fallback: string) =>
    state.values?.[k] ?? String(defaults[k] ?? fallback);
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
        <span className="mb-1 block text-xs text-neutral-400">Profile</span>
        <select name="profile" defaultValue={v("profile", profileNames[0] ?? "")} className={input}>
          {profileNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        {err("profile")}
      </label>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Label (optional)</span>
          <input
            name="label"
            defaultValue={v("label", "")}
            placeholder="e.g., size:small"
            className={input}
          />
          {err("label")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Risk level (optional)</span>
          <select name="riskLevel" defaultValue={v("riskLevel", "")} className={input}>
            <option value="">any</option>
            {RISK_LEVELS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          {err("riskLevel")}
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">App key (optional)</span>
          <input name="appKey" defaultValue={v("appKey", "")} placeholder="e.g., PM" className={input} />
          {err("appKey")}
        </label>
      </div>

      <label className="block">
        <span className="mb-1 block text-xs text-neutral-400">Position (optional)</span>
        <input
          name="position"
          type="number"
          min={0}
          defaultValue={v("position", "")}
          placeholder="appended at the end if left blank"
          className={input}
        />
        <p className="mt-1 text-xs text-neutral-500">
          Lower runs first. Rules are evaluated in order; the first whose conditions all match wins.
        </p>
        {err("position")}
      </label>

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
