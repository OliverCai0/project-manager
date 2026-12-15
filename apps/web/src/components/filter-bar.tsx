"use client";

import { ISSUE_STATES, RISK_LEVELS } from "@pm/shared";
import { usePathname, useRouter } from "next/navigation";
import { useRef } from "react";
import { FILTER_KEYS, type FilterValues, filterQueryString } from "@/lib/issue-filters";
import { PRIORITY_LABEL, stateLabel } from "@/lib/ui";

const field =
  "rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-600";

/**
 * Issue list filters. The state lives in the URL (shareable, back-button safe):
 * selects apply immediately, text fields on Enter or the Filter button.
 */
export function FilterBar({ values }: { values: FilterValues }) {
  const router = useRouter();
  const pathname = usePathname();
  const formRef = useRef<HTMLFormElement>(null);
  const hasFilters = FILTER_KEYS.some((k) => values[k]);

  function apply(fd: FormData) {
    const next: Partial<FilterValues> = {};
    for (const k of FILTER_KEYS) {
      const v = fd.get(k);
      if (typeof v === "string") next[k] = v;
    }
    router.push(`${pathname}${filterQueryString(next)}`);
  }

  return (
    <form
      // re-seed the fields whenever the URL changes (reload, back/forward)
      key={JSON.stringify(values)}
      ref={formRef}
      data-testid="filter-bar"
      onSubmit={(e) => {
        e.preventDefault();
        apply(new FormData(e.currentTarget));
      }}
      className="mb-6 flex flex-wrap items-center gap-2"
    >
      <select
        name="state"
        aria-label="Filter state"
        defaultValue={values.state}
        onChange={() => formRef.current?.requestSubmit()}
        className={field}
      >
        <option value="">Any state</option>
        {ISSUE_STATES.map((s) => (
          <option key={s} value={s}>
            {stateLabel(s)}
          </option>
        ))}
      </select>
      <select
        name="priority"
        aria-label="Filter priority"
        defaultValue={values.priority}
        onChange={() => formRef.current?.requestSubmit()}
        className={field}
      >
        <option value="">Any priority</option>
        {PRIORITY_LABEL.map((label, i) => (
          <option key={label} value={i}>
            {i === 0 ? "None" : label}
          </option>
        ))}
      </select>
      <select
        name="risk"
        aria-label="Filter risk"
        defaultValue={values.risk}
        onChange={() => formRef.current?.requestSubmit()}
        className={field}
      >
        <option value="">Any risk</option>
        {RISK_LEVELS.map((r) => (
          <option key={r} value={r}>
            {r} risk
          </option>
        ))}
      </select>
      <input
        name="label"
        aria-label="Filter labels"
        placeholder="labels"
        defaultValue={values.label}
        className={`${field} w-28`}
      />
      <input
        name="assignee"
        aria-label="Filter assignee"
        placeholder="assignee"
        defaultValue={values.assignee}
        className={`${field} w-32`}
      />
      <input
        name="parent"
        aria-label="Filter parent"
        placeholder="parent (PM-1)"
        defaultValue={values.parent}
        className={`${field} w-28`}
      />
      <input
        name="q"
        type="search"
        aria-label="Search issues"
        placeholder="Search…"
        defaultValue={values.q}
        className={`${field} w-44`}
      />
      <button
        type="submit"
        className="rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
      >
        Filter
      </button>
      {hasFilters ? (
        <button
          type="button"
          onClick={() => router.push(pathname)}
          className="text-xs text-neutral-500 hover:text-neutral-200"
        >
          Clear
        </button>
      ) : null}
    </form>
  );
}
