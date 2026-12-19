/**
 * Pure helpers for the issue filter bar: URL search params <-> filters. Unit-tested.
 */
import { ListIssuesQuery } from "@pm/shared";

export const FILTER_KEYS = ["state", "priority", "risk", "label", "assignee", "parent", "q"] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
/** Raw string values as shown in the filter form ("" = unset). */
export type FilterValues = Record<FilterKey, string>;

type SearchParams = Record<string, string | string[] | undefined>;

/** Validated filters for the API; an invalid hand-edited URL falls back to no filters. */
export function parseIssueFilters(sp: SearchParams, opts: { defaultLimit?: number } = {}): ListIssuesQuery {
  const parsed = ListIssuesQuery.safeParse(sp);
  const q = parsed.success ? parsed.data : ListIssuesQuery.parse({});
  if (sp.limit === undefined && opts.defaultLimit) q.limit = opts.defaultLimit;
  return q;
}

/** Seed values for the filter form (first value wins for repeated params). */
export function filterFormValues(sp: SearchParams): FilterValues {
  const out = {} as FilterValues;
  for (const k of FILTER_KEYS) {
    const v = sp[k];
    out[k] = (Array.isArray(v) ? v[0] : v) ?? "";
  }
  return out;
}

/** Query string for the given form values; empty fields are dropped. "" when nothing is set. */
export function filterQueryString(values: Partial<FilterValues>): string {
  const params = new URLSearchParams();
  for (const k of FILTER_KEYS) {
    const v = values[k]?.trim();
    if (v) params.set(k, v);
  }
  return params.size ? `?${params}` : "";
}

export function hasActiveFilters(q: ListIssuesQuery): boolean {
  return Boolean(
    q.state?.length || q.priority !== undefined || q.risk || q.label?.length || q.assignee || q.parent || q.q,
  );
}
