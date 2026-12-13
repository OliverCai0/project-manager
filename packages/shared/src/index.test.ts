import { describe, expect, it } from "vitest";
import { AppKey, CreateIssueInput, formatIssueRef, ListIssuesQuery, parseIssueRef } from "./index";

describe("issue refs", () => {
  it("round-trips", () => {
    expect(parseIssueRef(formatIssueRef("PM", 12))).toEqual({ appKey: "PM", number: 12 });
  });
  it("rejects malformed refs", () => {
    expect(parseIssueRef("pm-1")).toBeNull();
    expect(parseIssueRef("PM-")).toBeNull();
    expect(parseIssueRef("P-1")).toBeNull();
  });
});

describe("schemas", () => {
  it("validates app keys", () => {
    expect(AppKey.safeParse("PM").success).toBe(true);
    expect(AppKey.safeParse("pm").success).toBe(false);
    expect(AppKey.safeParse("1PM").success).toBe(false);
  });
  it("applies issue defaults", () => {
    const parsed = CreateIssueInput.parse({ title: "x" });
    expect(parsed).toMatchObject({ state: "backlog", priority: 0, riskLevel: "low", labels: [] });
  });
  it("parses comma-separated state filter", () => {
    expect(ListIssuesQuery.parse({ state: "todo,in_progress" }).state).toEqual(["todo", "in_progress"]);
    expect(ListIssuesQuery.safeParse({ state: "nope" }).success).toBe(false);
  });
});
