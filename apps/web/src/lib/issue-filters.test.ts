import { describe, expect, it } from "vitest";
import { filterFormValues, filterQueryString, hasActiveFilters, parseIssueFilters } from "./issue-filters";

describe("parseIssueFilters", () => {
  it("parses URL search params into a validated query", () => {
    const q = parseIssueFilters({ state: "todo", label: ["ui", "search"], q: "login", priority: "2" });
    expect(q).toMatchObject({ state: ["todo"], label: ["ui", "search"], q: "login", priority: 2 });
    expect(hasActiveFilters(q)).toBe(true);
  });

  it("falls back to no filters on an invalid hand-edited URL", () => {
    const q = parseIssueFilters({ state: "nope", priority: "99" }, { defaultLimit: 100 });
    expect(hasActiveFilters(q)).toBe(false);
    expect(q.limit).toBe(100);
  });

  it("keeps an explicit limit but applies the page default otherwise", () => {
    expect(parseIssuesLimit({ limit: "10" })).toBe(10);
    expect(parseIssuesLimit({})).toBe(100);
  });
});

function parseIssuesLimit(sp: Record<string, string>) {
  return parseIssueFilters(sp, { defaultLimit: 100 }).limit;
}

describe("filterQueryString / filterFormValues", () => {
  it("round-trips form values through the URL, dropping empty fields", () => {
    const qs = filterQueryString({ state: "todo", label: "ui", q: "login page", assignee: "  " });
    expect(qs).toBe("?state=todo&label=ui&q=login+page");
    const sp = Object.fromEntries(new URLSearchParams(qs.slice(1)));
    expect(filterFormValues(sp)).toEqual({
      state: "todo",
      priority: "",
      risk: "",
      label: "ui",
      assignee: "",
      parent: "",
      q: "login page",
    });
  });

  it("returns an empty string when nothing is set", () => {
    expect(filterQueryString({})).toBe("");
    expect(hasActiveFilters(parseIssueFilters({}))).toBe(false);
  });
});
