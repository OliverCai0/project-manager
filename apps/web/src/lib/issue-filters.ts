import { ListIssuesQuery } from "@pm/shared";

export type SearchParams = Record<string, string | string[] | undefined>;

/** Filter keys the UI exposes in the URL; mirrored by the FilterBar form fields. */
export const FILTER_KEYS = ["q", "state", "priority", "risk", "label", "assignee"] as const;

/** Parse URL search params into a validated issue-list query. Invalid params fall back to no filters. */
export function parseIssueFilters(sp: SearchParams, limit = 100): ListIssuesQuery {
  const input: Record<string, unknown> = { limit };
  for (const key of FILTER_KEYS) {
    const value = sp[key];
    if (value !== undefined && value !== "") input[key] = value;
  }
  const parsed = ListIssuesQuery.safeParse(input);
  return parsed.success ? parsed.data : ListIssuesQuery.parse({ limit });
}

export function hasActiveFilters(sp: SearchParams): boolean {
  return FILTER_KEYS.some((key) => sp[key] !== undefined && sp[key] !== "");
}
