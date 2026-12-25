import { CreateIssueInput } from "@pm/shared";
import { describe, expect, it } from "vitest";
import { ISSUE_DRAFT_JSON_SCHEMA, IssueDraftSchema, toCreateIssueInput } from "./issue-draft";

const DRAFT = IssueDraftSchema.parse({
  title: "Fix flaky CI retry",
  description: "Retry the DB connection setup with backoff.",
  acceptanceCriteria: ["Connection retries with backoff", "Retries are logged"],
  priority: 3,
  riskLevel: "low",
  labels: ["ci"],
  dependencies: ["PM-31"],
});

describe("toCreateIssueInput", () => {
  it("flattens acceptanceCriteria into a bulleted string and drops dependencies", () => {
    const input = toCreateIssueInput(DRAFT);
    expect(() => CreateIssueInput.parse(input)).not.toThrow();
    expect(input.acceptanceCriteria).toBe("- Connection retries with backoff\n- Retries are logged");
    expect(input).not.toHaveProperty("dependencies");
    expect(input.labels).toEqual(["ci"]);
  });

  it("defaults labels/dependencies to an empty array when omitted", () => {
    const draft = IssueDraftSchema.parse({
      title: "x",
      description: "y",
      acceptanceCriteria: ["z"],
      priority: 0,
      riskLevel: "low",
    });
    expect(draft.labels).toEqual([]);
    expect(draft.dependencies).toEqual([]);
  });
});

describe("ISSUE_DRAFT_JSON_SCHEMA", () => {
  it("caps every maxLength at or below 1000 so Ollama's grammar compiler doesn't choke", () => {
    const collectMaxLengths = (node: unknown, out: number[] = []): number[] => {
      if (Array.isArray(node)) {
        for (const v of node) collectMaxLengths(v, out);
      } else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (k === "maxLength" && typeof v === "number") out.push(v);
          else collectMaxLengths(v, out);
        }
      }
      return out;
    };
    const lengths = collectMaxLengths(ISSUE_DRAFT_JSON_SCHEMA);
    expect(lengths.length).toBeGreaterThan(0);
    for (const n of lengths) expect(n).toBeLessThanOrEqual(1000);
  });

  it("leaves the real validation schema's generous limits untouched", () => {
    expect(IssueDraftSchema.shape.description.maxLength).toBe(100_000);
  });
});
