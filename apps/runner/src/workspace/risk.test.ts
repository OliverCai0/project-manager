import { describe, expect, it } from "vitest";
import type { ChangedFile } from "./protected";
import { classifyRisk, LOW_RISK_MAX_FILES, LOW_RISK_MAX_LINES, parseNumstat } from "./risk";

const files = (...paths: string[]): ChangedFile[] => paths.map((path) => ({ status: "M", path }));
const low = (paths: string[], over: Partial<Parameters<typeof classifyRisk>[0]> = {}) =>
  classifyRisk({ files: files(...paths), linesChanged: 10, issueRiskLevel: "low", ...over });

describe("classifyRisk (PM-25)", () => {
  it("accepts a small, boring change on a low-risk issue", () => {
    const r = low(["apps/web/src/components/button.tsx", "packages/api/src/services/issues.ts"]);
    expect(r).toEqual({ low: true, reasons: [] });
  });

  it("rejects when the issue riskLevel is not low", () => {
    for (const level of ["medium", "high"]) {
      const r = low(["src/a.ts"], { issueRiskLevel: level });
      expect(r.low).toBe(false);
      expect(r.reasons).toEqual([`the issue is marked ${level}-risk by the owner/planner`]);
    }
    // missing riskLevel defaults to low (schema default), not a rejection
    expect(low(["src/a.ts"], { issueRiskLevel: undefined }).low).toBe(true);
  });

  it("rejects migrations and schema changes", () => {
    expect(low(["packages/db/migrations/0003_add_col.sql"]).reasons).toEqual([
      "touches database migrations (packages/db/migrations/0003_add_col.sql)",
    ]);
    expect(low(["packages/db/src/schema.ts"]).low).toBe(false);
  });

  it("rejects auth / credential code", () => {
    for (const p of [
      "packages/api/src/principal.ts",
      "packages/api/src/auth/middleware.ts",
      "packages/db/src/tokens.ts",
      "apps/web/src/lib/secrets.ts",
    ]) {
      const r = low([p]);
      expect(r.low, p).toBe(false);
      expect(r.reasons[0]).toContain("auth / credential");
    }
  });

  it("rejects .github and critical tests", () => {
    expect(low([".github/workflows/ci.yml"]).reasons[0]).toContain(".github");
    expect(low(["tests/critical/board.spec.ts"]).reasons[0]).toContain("critical test suite");
    expect(low([".githooks/pre-commit"]).low).toBe(false);
    // ADDED critical tests are allowed in a PR (PM-44) but still never auto-merge: a human reviews them.
    const added = classifyRisk({
      files: [{ status: "A", path: "tests/critical/new.spec.ts" }],
      linesChanged: 10,
      issueRiskLevel: "low",
    });
    expect(added.low).toBe(false);
    expect(added.reasons[0]).toContain("critical test suite");
  });

  it("rejects dependency and tooling-config changes", () => {
    expect(low(["package.json"]).reasons[0]).toContain("dependencies");
    expect(low(["apps/web/package.json"]).low).toBe(false);
    expect(low(["pnpm-lock.yaml"]).low).toBe(false);
    for (const p of ["turbo.json", "biome.json", "playwright.config.ts", "AGENTS.md"])
      expect(low([p]).low, p).toBe(false);
    expect(low(["apps/web/.env.example"]).low).toBe(false);
  });

  it("rejects changes to the runner's own safety / merge-gate code", () => {
    for (const path of [
      "apps/runner/src/workspace/risk.ts",
      "apps/runner/src/workspace/protected.ts",
      "apps/runner/src/workspace/pipeline.ts",
      "apps/runner/src/executors/claude.ts",
      "apps/runner/src/resources.ts",
      "apps/runner/src/config.ts",
      "apps/runner/src/self-update.ts",
      "packages/api/src/services/runs.ts",
    ]) {
      const r = low([path]);
      expect(r.low, path).toBe(false);
      expect(r.reasons.join(" "), path).toContain("runner safety / merge-gate code");
    }
    expect(low(["apps/runner/README.md"]).low).toBe(true);
  });

  it("rejects big diffs and wide diffs, with every reason listed", () => {
    expect(low(["src/a.ts"], { linesChanged: LOW_RISK_MAX_LINES + 1 }).reasons).toEqual([
      `diff too large (${LOW_RISK_MAX_LINES + 1} lines > ${LOW_RISK_MAX_LINES})`,
    ]);
    const wide = Array.from({ length: LOW_RISK_MAX_FILES + 1 }, (_, i) => `src/f${i}.ts`);
    expect(low(wide).reasons).toEqual([`too many files changed (${wide.length} > ${LOW_RISK_MAX_FILES})`]);

    const r = classifyRisk({
      files: files("packages/db/migrations/0004_x.sql", ".github/workflows/ci.yml"),
      linesChanged: 1000,
      issueRiskLevel: "high",
    });
    expect(r.low).toBe(false);
    expect(r.reasons).toHaveLength(4); // riskLevel + two paths + diff size
  });

  it("reports each path reason once, on its first matching file", () => {
    const r = low(["packages/db/migrations/0001_a.sql", "packages/db/migrations/0002_b.sql"]);
    expect(r.reasons).toEqual(["touches database migrations (packages/db/migrations/0001_a.sql)"]);
  });
});

describe("parseNumstat", () => {
  it("sums added+deleted and treats binary files as 0", () => {
    expect(parseNumstat("10\t2\tsrc/a.ts\n-\t-\tlogo.png\n0\t5\tsrc/b.ts\n")).toBe(17);
    expect(parseNumstat("")).toBe(0);
    expect(parseNumstat("garbage line")).toBe(0);
  });
});
