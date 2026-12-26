"use client";

import { ISSUE_STATES, type IssueState } from "@pm/shared";
import { useRef, useTransition } from "react";

/** Changing the select immediately submits the (server action) form. */
export function StateSelect({
  state,
  action,
}: {
  state: IssueState;
  action: (fd: FormData) => Promise<void>;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  return (
    <form ref={formRef} action={(fd) => startTransition(() => action(fd))}>
      <select
        name="state"
        aria-label="Change state"
        defaultValue={state}
        disabled={pending}
        onChange={() => formRef.current?.requestSubmit()}
        className="min-h-11 rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-100 sm:min-h-0"
      >
        {ISSUE_STATES.map((s) => (
          <option key={s} value={s}>
            {s.replace("_", " ")}
          </option>
        ))}
      </select>
    </form>
  );
}
