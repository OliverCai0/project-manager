import { ApiError, type IssueDto, listIssues } from "@pm/api";
import type { Db } from "@pm/db";
import type { ListIssuesQuery } from "@pm/shared";

/** List issues for a page; filter errors (e.g. an unknown parent ref in the URL) render as an empty list. */
export async function listIssuesSafe(db: Db, appKey: string, q: ListIssuesQuery): Promise<IssueDto[]> {
  try {
    return await listIssues(db, appKey, q);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) return [];
    throw err;
  }
}
