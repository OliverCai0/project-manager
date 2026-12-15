"use client";

import { ISSUE_STATES, RISK_LEVELS } from "@pm/shared";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ChangeEvent } from "react";
import { FILTER_KEYS } from "@/lib/issue-filters";
import { PRIORITY_LABEL, stateLabel } from "@/lib/ui";

const input =
  "rounded-md border border-neutral-800 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100 outline-none focus:border-neutral-500";

/**
 * Issue filter bar. All state lives in the URL query string (shareable, back-button safe):
 * selects apply on change, text fields on Enter/Apply.
 */
export function FilterBar() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const apply = (form: HTMLFormElement) => {
    const data = new FormData(form);
    const params = new URLSearchParams();
    for (const key of FILTER_KEYS) {
      const value = String(data.get(key) ?? "").trim();
      if (value) params.set(key, value);
    }
    router.push(params.size ? `${pathname}?${params}` : pathname, { scroll: false });
  };

  const submitOnChange = (e: ChangeEvent<HTMLSelectElement>) => e.currentTarget.form?.requestSubmit();

  return (
    <form
      // re-mount on URL changes (back/forward, Clear) so defaultValues stay in sync
      key={searchParams.toString()}
      data-testid="filter-bar"
      onSubmit={(e) => {
        e.preventDefault();
        apply(e.currentTarget);
      }}
      className="mb-8 flex flex-wrap items-center gap-2"
    >
      <input
        name="q"
        type="search"
        aria-label="Search"
        placeholder="Search issues…"
        defaultValue={searchParams.get("q") ?? ""}
        className={`${input} w-56`}
      />
      <select
        name="state"
        aria-label="State"
        defaultValue={searchParams.get("state") ?? ""}
        onChange={submitOnChange}
        className={input}
      >
        <option value="">All states</option>
        {ISSUE_STATES.map((s) => (
          <option key={s} value={s}>
            {stateLabel(s)}
          </option>
        ))}
      </select>
      <select
        name="priority"
        aria-label="Priority"
        defaultValue={searchParams.get("priority") ?? ""}
        onChange={submitOnChange}
        className={input}
      >
        <option value="">All priorities</option>
        {PRIORITY_LABEL.map((label, i) => (
          <option key={label} value={i}>
            {i === 0 ? "None" : label}
          </option>
        ))}
      </select>
      <select
        name="risk"
        aria-label="Risk"
        defaultValue={searchParams.get("risk") ?? ""}
        onChange={submitOnChange}
        className={input}
      >
        <option value="">All risks</option>
        {RISK_LEVELS.map((r) => (
          <option key={r} value={r}>
            {r}
          </option>
        ))}
      </select>
      <input
        name="label"
        aria-label="Labels"
        placeholder="Labels (comma-separated)"
        defaultValue={searchParams.get("label") ?? ""}
        className={`${input} w-48`}
      />
      <input
        name="assignee"
        aria-label="Assignee"
        placeholder="Assignee"
        defaultValue={searchParams.get("assignee") ?? ""}
        className={`${input} w-36`}
      />
      <button
        type="submit"
        className="rounded-md border border-neutral-800 px-2.5 py-1.5 text-sm text-neutral-300 hover:bg-neutral-900"
      >
        Apply
      </button>
      {searchParams.size > 0 ? (
        <Link href={pathname} className="px-1 text-sm text-neutral-400 hover:text-neutral-100">
          Clear
        </Link>
      ) : null}
    </form>
  );
}
