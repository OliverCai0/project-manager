/**
 * Deterministic risk classifier for auto-merge (PM-25). A change is "low risk" only when
 * NOTHING on this list applies — the rules are pure functions of the diff and the issue's
 * riskLevel, never of model output, so the merge decision is auditable and reproducible.
 * Anything not low-risk waits in review for a human.
 */
import type { ChangedFile } from "./protected";

export interface RiskInput {
  files: ChangedFile[];
  /** Total added + deleted lines across the diff (see parseNumstat; binary files count 0). */
  linesChanged: number;
  /** The issue's riskLevel as set by the owner/planner ("low" | "medium" | "high"). */
  issueRiskLevel?: string | null;
}

export interface RiskAssessment {
  low: boolean;
  /** Why the change is NOT low risk; empty when low. */
  reasons: string[];
}

/** A low-risk diff must stay small enough to eyeball — and to revert safely. */
export const LOW_RISK_MAX_LINES = 400;
export const LOW_RISK_MAX_FILES = 20;

/** Path rules that disqualify a change from auto-merge. First match per reason is reported. */
const RISKY_PATHS: { re: RegExp; reason: string }[] = [
  { re: /^packages\/db\/migrations\//, reason: "touches database migrations" },
  { re: /^packages\/db\/src\/schema\.ts$/, reason: "changes the database schema" },
  { re: /^tests\/critical\//, reason: "touches the protected critical test suite" },
  { re: /^\.github\//, reason: "touches CI / repo configuration (.github)" },
  { re: /^\.githooks\//, reason: "touches git hooks" },
  {
    // The code that decides what agents may merge must never approve changes to itself.
    re: /^apps\/runner\/src\/(workspace\/|executors\/|resources\.ts$|supervisor\.ts$|runner\.ts$|config\.ts$|self-update\.ts$|pr-keeper(-clients)?\.ts$)|^packages\/api\/src\/services\/runs\.ts$/,
    reason: "changes runner safety / merge-gate code",
  },
  {
    re: /auth|principal|credential|secret|token/i,
    reason: "touches auth / credential handling code",
  },
  {
    re: /(^|\/)package\.json$|^pnpm-lock\.yaml$|^pnpm-workspace\.yaml$|(^|\/)\.npmrc$/,
    reason: "changes dependencies / package manifests",
  },
  {
    re: /^(biome\.json|turbo\.json|playwright\.config\.ts|vercel\.json|AGENTS\.md|CLAUDE\.md)$/,
    reason: "changes repo tooling configuration",
  },
  { re: /(^|\/)\.env/, reason: "touches environment files" },
];

/** Sum added+deleted lines from `git diff --numstat` output ("-" for binary counts as 0). */
export function parseNumstat(out: string): number {
  let total = 0;
  for (const line of out.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line.trim());
    if (!m) continue;
    total += (m[1] === "-" ? 0 : Number(m[1])) + (m[2] === "-" ? 0 : Number(m[2]));
  }
  return total;
}

export function classifyRisk(input: RiskInput): RiskAssessment {
  const reasons: string[] = [];
  const level = input.issueRiskLevel ?? "low";
  if (level !== "low") reasons.push(`the issue is marked ${level}-risk by the owner/planner`);
  const seen = new Set<string>();
  for (const f of input.files) {
    for (const { re, reason } of RISKY_PATHS) {
      if (seen.has(reason) || !re.test(f.path)) continue;
      seen.add(reason);
      reasons.push(`${reason} (${f.path})`);
    }
  }
  if (input.files.length > LOW_RISK_MAX_FILES)
    reasons.push(`too many files changed (${input.files.length} > ${LOW_RISK_MAX_FILES})`);
  if (input.linesChanged > LOW_RISK_MAX_LINES)
    reasons.push(`diff too large (${input.linesChanged} lines > ${LOW_RISK_MAX_LINES})`);
  return { low: reasons.length === 0, reasons };
}
