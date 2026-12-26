/**
 * Reviewer step (PM-26): a separate Claude Code run — different prompt, strictly read-only —
 * that checks an opened agent PR against the issue's acceptance criteria, the claimed test
 * evidence, and protected paths. Its approval gates auto-merge; "request changes" fails the run
 * so the issue returns to `todo` with the feedback for the next attempt.
 */
import type { Issue } from "@pm/sdk";
import type { RunContext } from "../types";
import { exec } from "../workspace/exec";
import type { CriterionVerdict, ReviewInput, ReviewResult } from "../workspace/pipeline";
import { CLAUDE_BIN, claudeEnv } from "./claude-cli";
import { parseStreamLine, type StreamState } from "./claude-stream";

/** Read-only tools: the reviewer may inspect the diff and the repo, nothing else. */
export const REVIEWER_ALLOWED_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "LS",
  "TodoWrite",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git status:*)",
  "Bash(ls:*)",
  "Bash(cat:*)",
  "Bash(head:*)",
  "Bash(tail:*)",
  "Bash(grep:*)",
  "Bash(find:*)",
  "Bash(wc:*)",
];

/** Anything that mutates state is denied, even if a broader rule would allow it. */
export const REVIEWER_DISALLOWED_TOOLS = [
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git push:*)",
  "Bash(git checkout:*)",
  "Bash(git reset:*)",
  "Bash(git remote:*)",
  "Bash(gh:*)",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "Bash(pnpm:*)",
  "Bash(npm:*)",
  "Bash(node:*)",
  "Bash(rm:*)",
  "Bash(sudo:*)",
];

export interface NorthStar {
  title: string;
  body: string;
}

export function buildReviewPrompt(
  issue: Issue,
  input: ReviewInput,
  northStar?: NorthStar | null,
  northStarBudget = 2000,
): string {
  const files = input.files.map((f) => `- ${f.status} ${f.path}`).join("\n");
  const northStarSection = northStar
    ? `\n## North star\n${northStar.title}\n\n${northStar.body.slice(0, northStarBudget)}`
    : "";
  return [
    `You are a strict, READ-ONLY code reviewer. A coding agent opened a pull request for issue **${issue.ref}: ${issue.title}** and your approval gates its merge. You are in the PR's git worktree; the diff under review is \`git diff ${input.baseRef}...HEAD\`.`,
    "",
    "## Issue",
    issue.description?.trim() || "(no description)",
    "",
    "## Acceptance criteria",
    issue.acceptanceCriteria?.trim() ||
      "(none given — judge against the issue description and sound engineering practice)",
    northStarSection,
    "",
    "## The agent's summary of its work (claimed test evidence — verify, do not trust)",
    input.agentSummary?.trim() || "(none)",
    "",
    "## Changed files",
    files || "(none)",
    "",
    "## What to check",
    "1. Every acceptance criterion is implemented AND proven by a test — name the test(s).",
    "2. The claimed test evidence is real: the named tests exist in the diff or repo and actually assert the criterion.",
    "3. No protected paths are modified: .github/**, .githooks/**, AGENTS.md, CLAUDE.md, biome.json, playwright.config.ts, turbo.json, existing files in packages/db/migrations/**, or existing files in tests/critical/**. ADDING a new test file under tests/critical/** is allowed and encouraged.",
    "4. No secrets, no weakened tests, no unrelated or destructive changes.",
    "5. Changes align with or improve upon the north star.",
    "",
    "## Rules",
    "- READ-ONLY: never modify files, never commit, never push, never run package scripts or network commands.",
    "- Be skeptical and specific: cite files and test names as evidence.",
    '- E2E acceptance criteria: a new spec added under tests/critical/ is sufficient evidence — the required CI and "Preview critical tests" statuses run it before the merge gate lets the PR in. Do NOT require a local `pnpm test:critical` run; the agent is not allowed to run Playwright locally.',
    "- Approve only when every criterion clearly passes. When in doubt, request changes with concrete, actionable feedback.",
    "",
    "## Final message format",
    "End with exactly this structure:",
    "VERDICT: APPROVE or REQUEST_CHANGES",
    "CRITERIA:",
    "- [pass|fail|unclear] <criterion>: <evidence — file/test names>",
    "(one line per acceptance criterion)",
    "ALIGNMENT: [aligned|misaligned|unclear] with north star: <explanation>",
    "FEEDBACK: <required when requesting changes — concrete fixes for the next attempt>",
  ].join("\n");
}

export interface ParsedReview {
  verdict: "approve" | "request_changes" | null;
  criteria: CriterionVerdict[];
  alignment?: "aligned" | "misaligned" | "unclear" | null;
  feedback?: string;
}

/** Pull the VERDICT, per-criterion lines, ALIGNMENT and FEEDBACK out of the reviewer's final message. */
export function parseReviewMessage(text: string): ParsedReview {
  const v = /^\s*VERDICT:\s*(APPROVE|REQUEST[_ ]?CHANGES)\b/im.exec(text)?.[1]?.toUpperCase();
  const verdict = v === "APPROVE" ? "approve" : v ? "request_changes" : null;
  const criteria: CriterionVerdict[] = [];
  const re = /^\s*[-*]\s*\[(pass|fail|unclear)\]\s*(.+)$/gim;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    criteria.push({
      verdict: (m[1] ?? "unclear").toLowerCase() as CriterionVerdict["verdict"],
      text: (m[2] ?? "").trim(),
    });
  }
  const alignmentMatch = /^\s*ALIGNMENT:\s*(aligned|misaligned|unclear)\b/im.exec(text);
  const alignment =
    alignmentMatch && alignmentMatch[1]
      ? (alignmentMatch[1].toLowerCase() as "aligned" | "misaligned" | "unclear")
      : null;
  const feedback = /^FEEDBACK:\s*([\s\S]+)$/im.exec(text)?.[1]?.trim();
  const result: ParsedReview = { verdict, criteria };
  if (alignment !== null) result.alignment = alignment;
  if (feedback) result.feedback = feedback;
  return result;
}

/** Runs the read-only reviewer Claude in the PR worktree. Never throws: errors = not approved. */
export async function claudeReviewStep(
  ctx: RunContext,
  dir: string,
  input: ReviewInput,
): Promise<ReviewResult> {
  let northStar: NorthStar | null = null;
  try {
    const docs = await ctx.api.listDocuments(ctx.issue.appKey, {
      kind: "north_star",
      status: "accepted",
      limit: 1,
    });
    if (docs.length > 0 && docs[0]) {
      northStar = { title: docs[0].title, body: docs[0].body };
    }
  } catch (err) {
    ctx.log.warn("Failed to fetch north star document", { error: String(err) });
  }

  const args = [
    "-p",
    buildReviewPrompt(ctx.issue, input, northStar),
    "--output-format",
    "stream-json",
    "--verbose",
    "--allowedTools",
    REVIEWER_ALLOWED_TOOLS.join(","),
    "--disallowedTools",
    REVIEWER_DISALLOWED_TOOLS.join(","),
  ];
  // PM-38: the claim-time profile picks the reviewer model; env var is the fallback.
  const model = ctx.profile?.reviewerModel ?? process.env.PM_CLAUDE_MODEL;
  if (model) args.push("--model", model);

  const state: StreamState = {};
  let code: number;
  let tail: string;
  try {
    const r = await exec(CLAUDE_BIN(), args, {
      cwd: dir,
      env: await claudeEnv({ PM_ISSUE_REF: ctx.issue.ref }),
      signal: ctx.signal,
      timeoutMs: Number(process.env.PM_REVIEW_TIMEOUT_MS ?? 20 * 60_000),
      onLine: (line, stream) => {
        if (stream === "stderr") return;
        for (const e of parseStreamLine(line, state)) ctx.emit({ ...e, message: `reviewer: ${e.message}` });
      },
    });
    code = r.code;
    tail = r.tail;
  } catch (err) {
    return {
      verdict: "error",
      criteria: [],
      error: `reviewer failed to start: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (state.apiKeySource && state.apiKeySource !== "none") {
    // Defense in depth: never review on a metered key.
    return {
      verdict: "error",
      criteria: [],
      error: `refusing to use API key source "${state.apiKeySource}"`,
    };
  }
  const result = state.result;
  if (!result) {
    return {
      verdict: "error",
      criteria: [],
      error: `reviewer exited ${code} without a result: ${tail.slice(-500)}`,
    };
  }
  if (result.isError) {
    return {
      verdict: "error",
      criteria: [],
      error: `reviewer error: ${result.text.slice(0, 1000)}`,
      usage: result.usage,
    };
  }
  const parsed = parseReviewMessage(result.text);
  if (!parsed.verdict) {
    return {
      verdict: "error",
      criteria: parsed.criteria,
      error: `reviewer produced no VERDICT line: ${result.text.slice(0, 500)}`,
      usage: result.usage,
    };
  }
  // Approval must be unanimous: any failed or unclear criterion downgrades to request_changes.
  const verdict =
    parsed.verdict === "approve" && parsed.criteria.some((c) => c.verdict !== "pass")
      ? "request_changes"
      : parsed.verdict;
  const feedback =
    parsed.feedback ?? (verdict === "request_changes" ? result.text.slice(0, 2000) : undefined);
  return { verdict, criteria: parsed.criteria, ...(feedback ? { feedback } : {}), usage: result.usage };
}
