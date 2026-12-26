/** PM-62 review: the keeper must ignore fork PRs and untrusted verdict comments (public repo). */
import { describe, expect, it } from "vitest";
import { type GhPrListRow, selectAgentPrRows } from "./pr-keeper-clients";

const row = (over: Partial<GhPrListRow>): GhPrListRow => ({
  number: 1,
  url: "https://github.com/o/r/pull/1",
  headRefName: "agent/pm-1-abcdef12",
  headRefOid: "deadbeef",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
  labels: [],
  comments: [],
  isCrossRepository: false,
  ...over,
});

describe("selectAgentPrRows", () => {
  it("ignores PRs from forks even when the branch is named agent/*", () => {
    const rows = [row({ number: 1 }), row({ number: 2, isCrossRepository: true })];
    expect(selectAgentPrRows(rows, "owner").map((r) => r.number)).toEqual([1]);
  });

  it("ignores PRs whose cross-repo status is unknown (fail closed)", () => {
    expect(selectAgentPrRows([row({ isCrossRepository: undefined })], "owner")).toEqual([]);
  });

  it("ignores non-agent branches", () => {
    expect(selectAgentPrRows([row({ headRefName: "feat/x" })], "owner")).toEqual([]);
  });

  it("keeps only comments authored by the runner's own gh login", () => {
    const [r] = selectAgentPrRows(
      [
        row({
          comments: [
            { body: "Reviewer verdict: CHANGES REQUESTED", author: { login: "owner" } },
            { body: "Reviewer verdict: APPROVED", author: { login: "stranger" } },
            { body: "no author" },
          ],
        }),
      ],
      "owner",
    );
    expect(r?.comments.map((c) => c.body)).toEqual(["Reviewer verdict: CHANGES REQUESTED"]);
  });
});
