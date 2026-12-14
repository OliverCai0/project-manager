import { CreateIssueInput, UpdateIssueInput } from "@pm/shared";
import { describe, expect, it } from "vitest";
import { parseLabels, toIssueInput, zodFieldErrors } from "./issue-form";

describe("issue form parsing", () => {
  it("parses labels: trims, drops empties, dedupes", () => {
    expect(parseLabels(" ui, api ,,ui ")).toEqual(["ui", "api"]);
  });

  it("create: omits empty optionals and coerces priority", () => {
    const input = toIssueInput(
      { title: "  Hello ", description: "", priority: "2", labels: "a,b", state: "todo", assignee: " " },
      "create",
    );
    expect(input).toEqual({ title: "Hello", priority: 2, labels: ["a", "b"], state: "todo" });
    expect(CreateIssueInput.safeParse(input).success).toBe(true);
  });

  it("update: empty optional text clears the field", () => {
    const input = toIssueInput({ description: "", assignee: "", parentRef: "" }, "update");
    expect(input).toEqual({ description: null, assignee: null, parentRef: null });
    expect(UpdateIssueInput.safeParse(input).success).toBe(true);
  });

  it("reports field errors for a blank title", () => {
    const r = CreateIssueInput.safeParse(toIssueInput({ title: "   " }, "create"));
    expect(r.success).toBe(false);
    if (!r.success) expect(zodFieldErrors(r.error).title).toBeTruthy();
  });

  it("rejects an invalid state value", () => {
    const r = UpdateIssueInput.safeParse(toIssueInput({ state: "bogus" }, "update"));
    expect(r.success).toBe(false);
    if (!r.success) expect(zodFieldErrors(r.error).state).toBeTruthy();
  });
});
