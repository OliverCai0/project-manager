/**
 * Pure helpers for the board view (PM-6): which columns to show and which issue goes where.
 */
import type { IssueState } from "@pm/shared";

/** Board columns, left to right. `cancelled` is hidden unless explicitly filtered for. */
export const BOARD_COLUMNS: IssueState[] = ["backlog", "todo", "in_progress", "in_review", "blocked", "done"];

/** Columns to render: the filtered states (in board order) if a state filter is set, else the defaults. */
export function boardColumns(stateFilter?: IssueState[]): IssueState[] {
  if (!stateFilter?.length) return BOARD_COLUMNS;
  const order: IssueState[] = [...BOARD_COLUMNS, "cancelled"];
  return order.filter((s) => stateFilter.includes(s));
}

/** Groups issues by state into the given columns (other states are dropped), keeping input order. */
export function groupByState<T extends { state: IssueState }>(
  issues: T[],
  columns: IssueState[],
): Record<IssueState, T[]> {
  const out = Object.fromEntries(columns.map((c) => [c, [] as T[]])) as Record<IssueState, T[]>;
  for (const i of issues) out[i.state]?.push(i);
  return out;
}
