"use client";

import { TOKEN_SCOPES } from "@pm/shared";
import { useActionState } from "react";
import type { TokenFormState } from "@/app/actions/tokens";

const input =
  "w-full rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500";

/** Create-token form (PM-7). Shows the new token's plaintext once, right after creation. */
export function TokenForm({
  action,
}: {
  action: (prev: TokenFormState, fd: FormData) => Promise<TokenFormState>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <div className="space-y-4">
      {state.created ? (
        <div
          role="status"
          className="rounded-md border border-emerald-900 bg-emerald-950 p-3 text-sm"
          data-testid="token-created"
        >
          <p className="mb-2 text-emerald-200">
            Token <strong>{state.created.name}</strong> ({state.created.principal},{" "}
            {state.created.scopes.join(", ")}) created. Copy it now — it won't be shown again.
          </p>
          <input
            readOnly
            aria-label="New token"
            value={state.created.plaintext}
            onFocus={(e) => e.currentTarget.select()}
            className={`${input} font-mono text-xs`}
          />
        </div>
      ) : null}
      {state.error ? (
        <p role="alert" className="rounded-md bg-red-950 px-3 py-2 text-sm text-red-300">
          {state.error}
        </p>
      ) : null}
      <form action={formAction} className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Name</span>
          <input name="name" required maxLength={100} placeholder="e.g. cloud-runner" className={input} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-neutral-400">Principal</span>
          <input
            name="principal"
            required
            placeholder="agent:name, runner:name or service:name"
            className={input}
          />
        </label>
        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-xs text-neutral-400">Scopes</legend>
          <div className="flex flex-wrap gap-4">
            {TOKEN_SCOPES.map((s) => (
              <label key={s} className="flex min-h-11 items-center gap-2 text-sm text-neutral-300 sm:min-h-0">
                <input type="checkbox" name="scopes" value={s} defaultChecked={s === "read"} />
                {s}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-neutral-500">
            Grant the least needed. <code>admin</code> can list tokens and change profiles; only you (signed
            in) can create or revoke tokens.
          </p>
        </fieldset>
        <div className="sm:col-span-2">
          <button
            type="submit"
            disabled={pending}
            className="min-h-11 rounded-md bg-neutral-100 px-4 py-2 text-sm font-medium text-neutral-900 disabled:opacity-50"
          >
            {pending ? "Creating…" : "Create token"}
          </button>
        </div>
      </form>
    </div>
  );
}
