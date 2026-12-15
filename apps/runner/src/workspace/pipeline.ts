/**
 * The work pipeline every agent run goes through. The agent step is pluggable (PM-15: Claude Code);
 * everything around it is enforced by the runner, not trusted to the agent:
 *
 *   worktree (fresh branch from origin/<base>) → agent → commit → protected-path check
 *   → validation ladder (runner-executed) → push → PR → review gate (PM-26) → cleanup (always)
 *
 * The review gate is a separate read-only reviewer whose verdict is posted on the PR and the
 * issue. "Request changes" fails the run — the API then requeues the issue to `todo` and
 * increments its attempt count — and auto-merge only ever happens on an explicit approval.
 */
import type { Dirent } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { RunUsage } from "@pm/sdk";
import { RESOURCE_LIMIT_ENV } from "../resources";
import type { ExecutionResult, RunContext } from "../types";
import { exec, run, sanitizedEnv } from "./exec";
import { type ChangedFile, parseNameStatus, protectedViolations } from "./protected";

export interface AgentStepResult {
  ok: boolean;
  /** One-paragraph summary for the PR body / issue comment. */
  summary: string;
  /** Suggested commit / PR title. */
  title?: string;
  error?: string;
  usage?: RunUsage;
}

export interface CriterionVerdict {
  verdict: "pass" | "fail" | "unclear";
  /** The criterion plus the reviewer's evidence (test names, file refs). */
  text: string;
}

export interface ReviewResult {
  /** "error" = the review could not be completed; treated as NOT approved. */
  verdict: "approve" | "request_changes" | "error";
  criteria: CriterionVerdict[];
  /** Actionable feedback for the next attempt (required when requesting changes). */
  feedback?: string;
  error?: string;
  usage?: RunUsage;
}

export interface ReviewInput {
  prUrl: string;
  branch: string;
  /** Diff base, e.g. "origin/main" (the PR diff is `git diff <baseRef>...HEAD`). */
  baseRef: string;
  files: ChangedFile[];
  /** The worker agent's claimed summary / test evidence. */
  agentSummary: string;
  title: string;
}

export type ReviewStep = (ctx: RunContext, dir: string, input: ReviewInput) => Promise<ReviewResult>;

export interface PipelineDeps {
  /** Runs the agent inside `dir` (the worktree). */
  agent: (ctx: RunContext, dir: string) => Promise<AgentStepResult>;
  /** Validation command run by the runner in the worktree (default: pnpm install + pnpm validate). */
  validate?: { cmd: string; args: string[] }[];
  /** Opens the PR and returns its URL. Default uses the `gh` CLI (owner's login). */
  openPr?: (opts: {
    dir: string;
    branch: string;
    base: string;
    title: string;
    body: string;
  }) => Promise<string>;
  /** Reviews the opened PR (PM-26). Without a reviewer there is never an auto-merge. */
  review?: ReviewStep;
  /** Posts the review verdict on the PR. Default uses the `gh` CLI. */
  postPrComment?: (opts: { dir: string; prUrl: string; body: string }) => Promise<void>;
  /** Merges an approved PR. Default: `gh pr merge --squash --auto` (waits for checks). */
  mergePr?: (opts: { dir: string; prUrl: string }) => Promise<void>;
  /** Auto-merge reviewer-approved PRs (falls back to config.autoMerge). */
  autoMerge?: boolean;
  baseBranch?: string;
  remote?: string;
  validateTimeoutMs?: number;
}

export const DEFAULT_VALIDATION = [
  { cmd: "pnpm", args: ["install", "--frozen-lockfile", "--prefer-offline"] },
  { cmd: "pnpm", args: ["validate"] },
];

/**
 * Validation must never replay caches the agent could have forged in the worktree (PM-30):
 * TURBO_FORCE makes turbo ignore all cache reads; remote-cache creds (TURBO_*) are stripped
 * by sanitizedEnv.
 */
export const VALIDATION_ENV = { CI: "true", TURBO_FORCE: "true", ...RESOURCE_LIMIT_ENV } as const;

/**
 * Delete every worktree-local Turborepo cache the agent may have written: any `.turbo`
 * directory (repo root and per-package) and any `node_modules/.cache/turbo`. Does not
 * descend into `node_modules` or `.git` otherwise. Returns the removed paths.
 */
export async function removeTurboCaches(root: string): Promise<string[]> {
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.name === ".turbo") {
        await rm(path, { recursive: true, force: true });
        removed.push(relative(root, path));
      } else if (entry.name === "node_modules") {
        const cache = join(path, ".cache", "turbo");
        const exists = await stat(cache).then(
          () => true,
          () => false,
        );
        if (exists) {
          await rm(cache, { recursive: true, force: true });
          removed.push(relative(root, cache));
        }
      } else {
        await walk(path);
      }
    }
  };
  await walk(root);
  return removed;
}

export function branchName(issueRef: string, runId: string): string {
  return `agent/${issueRef.toLowerCase()}-${runId.slice(0, 8)}`;
}

async function ghCreatePr(opts: { dir: string; branch: string; base: string; title: string; body: string }) {
  const out = await run(
    "gh",
    ["pr", "create", "--base", opts.base, "--head", opts.branch, "--title", opts.title, "--body", opts.body],
    opts.dir,
  );
  const url = out.split("\n").find((l) => l.startsWith("https://"));
  if (!url) throw new Error(`gh pr create returned no URL: ${out}`);
  return url;
}

async function ghPrComment(opts: { dir: string; prUrl: string; body: string }) {
  await run("gh", ["pr", "comment", opts.prUrl, "--body", opts.body], opts.dir);
}

async function ghMergePr(opts: { dir: string; prUrl: string }) {
  await run("gh", ["pr", "merge", opts.prUrl, "--squash", "--auto"], opts.dir);
}

function addNum(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/** Combine worker + reviewer usage into the run's total. */
export function mergeUsage(a?: RunUsage, b?: RunUsage): RunUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: addNum(a.inputTokens, b.inputTokens),
    outputTokens: addNum(a.outputTokens, b.outputTokens),
    cacheReadTokens: addNum(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: addNum(a.cacheWriteTokens, b.cacheWriteTokens),
    costUsd: addNum(a.costUsd, b.costUsd),
    durationMs: addNum(a.durationMs, b.durationMs),
    model: a.model ?? b.model,
  };
}

const VERDICT_ICON = { pass: "✅", fail: "❌", unclear: "❓" } as const;

/** One markdown body posted both as a PR comment and an issue comment. */
export function formatReviewComment(
  review: ReviewResult,
  info: { issueRef: string; prUrl: string; attempt: number },
): string {
  const head =
    review.verdict === "approve"
      ? "**Reviewer verdict: APPROVED ✅**"
      : review.verdict === "request_changes"
        ? "**Reviewer verdict: CHANGES REQUESTED ❌** — the issue returns to `todo` for another attempt"
        : "**Reviewer verdict: REVIEW FAILED ⚠️** — not approved; a human should review";
  const criteria = review.criteria.length
    ? review.criteria.map((c) => `- ${VERDICT_ICON[c.verdict]} ${c.text}`).join("\n")
    : "- (no per-criterion verdicts reported)";
  return [
    `${head} — ${info.issueRef} (attempt ${info.attempt})`,
    `PR: ${info.prUrl}`,
    `### Acceptance criteria\n${criteria}`,
    review.feedback ? `### Feedback\n${review.feedback}` : "",
    review.error ? `### Review error\n${review.error}` : "",
    "🤖 Automated review by the Project Manager reviewer agent",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function runPipeline(ctx: RunContext, deps: PipelineDeps): Promise<ExecutionResult> {
  const { issue, run: runRow, config } = ctx;
  const repo = config.repos[issue.appKey];
  if (!repo) return { status: "failed", error: `no local repo configured for app ${issue.appKey}` };

  const remote = deps.remote ?? "origin";
  const base = deps.baseBranch ?? "main";
  const branch = branchName(issue.ref, runRow.id);
  const dir = join(config.workRoot, `${issue.ref.toLowerCase()}-${runRow.id.slice(0, 8)}`);
  const step = (message: string, data?: Record<string, unknown>) => {
    ctx.emit({ type: "status", message, data });
    ctx.log.info(message, { run: runRow.id, ...data });
  };

  let usage: RunUsage | undefined;
  try {
    // 1. Fresh worktree on a new branch from the latest remote base.
    await mkdir(config.workRoot, { recursive: true });
    step(`fetching ${remote}/${base}`);
    await run("git", ["fetch", remote, base], repo, ctx.signal);
    await run("git", ["worktree", "add", "-b", branch, dir, `${remote}/${base}`], repo, ctx.signal);
    ctx.setBranch(branch);
    step("worktree ready", { dir, branch });

    // 2. Agent does the work.
    const agent = await deps.agent(ctx, dir);
    usage = agent.usage;
    if (!agent.ok) return { status: "failed", error: agent.error ?? "agent reported failure", usage, branch };

    // 3. Commit anything the agent left uncommitted.
    await run("git", ["add", "-A"], dir);
    const dirty = (await exec("git", ["diff", "--cached", "--quiet"], { cwd: dir })).code !== 0;
    const title = agent.title?.trim() || `${issue.ref}: ${issue.title}`;
    if (dirty) {
      await run(
        "git",
        [
          "-c",
          "user.name=PM Agent",
          "-c",
          "user.email=agent@project-manager.invalid",
          "commit",
          "-q",
          "-m",
          title,
        ],
        dir,
      );
    }
    const files: ChangedFile[] = parseNameStatus(
      await run("git", ["diff", "--name-status", `${remote}/${base}...HEAD`], dir),
    );
    if (!files.length) return { status: "failed", error: "agent made no changes", usage, branch };
    step("changes committed", { files: files.length });

    // 4. Protected paths.
    const violations = protectedViolations(files, issue.labels);
    if (violations.length) {
      ctx.emit({ type: "validation", message: "protected paths modified", data: { violations } });
      return {
        status: "failed",
        error: `protected paths modified without the allow-protected label: ${violations.join(", ")}`,
        usage,
        branch,
      };
    }

    // 5. Validation ladder, executed by the runner (never trusted to the agent). The agent could
    // have forged green turbo caches in the worktree, so they are deleted and cache reads are
    // force-disabled for every validation command (PM-30).
    const clearedCaches = await removeTurboCaches(dir);
    if (clearedCaches.length) step("cleared agent-created turbo caches", { removed: clearedCaches });
    for (const { cmd, args } of deps.validate ?? DEFAULT_VALIDATION) {
      const label = `${cmd} ${args.join(" ")}`;
      step(`validating: ${label}`);
      const startedAt = Date.now();
      const r = await exec(cmd, args, {
        cwd: dir,
        env: sanitizedEnv(VALIDATION_ENV),
        signal: ctx.signal,
        timeoutMs: deps.validateTimeoutMs ?? 20 * 60_000,
      });
      ctx.emit({
        type: "validation",
        message: `${label} → exit ${r.code}`,
        data: { ok: r.code === 0, durationMs: Date.now() - startedAt, tail: r.tail.slice(-8000) },
      });
      if (r.code !== 0) {
        return { status: "failed", error: `validation failed: ${label} (exit ${r.code})`, usage, branch };
      }
    }

    // 6. Push + PR.
    step("pushing branch");
    await run("git", ["push", "-u", remote, branch], dir, ctx.signal);
    const body = [
      `Implements **${issue.ref}**: ${issue.title}`,
      agent.summary,
      issue.acceptanceCriteria ? `### Acceptance criteria\n${issue.acceptanceCriteria}` : "",
      `### Runner\n- run \`${runRow.id}\` (attempt ${runRow.attempt}) on \`${config.name}\`\n- validation: ${(deps.validate ?? DEFAULT_VALIDATION).map((v) => `\`${v.cmd} ${v.args.join(" ")}\``).join(", ")} ✅\n- files changed: ${files.length}`,
      "🤖 Opened by the Project Manager runner",
    ]
      .filter(Boolean)
      .join("\n\n");
    const prUrl = await (deps.openPr ?? ghCreatePr)({ dir, branch, base, title, body });
    step("pull request opened", { prUrl });

    // 7. Review gate (PM-26): a separate read-only reviewer checks the PR against the acceptance
    // criteria. Its verdict is posted on the PR and the issue; approval is required for auto-merge.
    if (deps.review) {
      step("reviewing PR against acceptance criteria", { prUrl });
      let review: ReviewResult;
      try {
        review = await deps.review(ctx, dir, {
          prUrl,
          branch,
          baseRef: `${remote}/${base}`,
          files,
          agentSummary: agent.summary,
          title,
        });
      } catch (err) {
        review = {
          verdict: "error",
          criteria: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
      usage = mergeUsage(usage, review.usage);
      ctx.emit({
        type: "status",
        message: `review verdict: ${review.verdict}`,
        data: {
          criteria: review.criteria.map((c) => `${c.verdict}: ${c.text}`),
          feedback: review.feedback,
          error: review.error,
        },
      });
      const comment = formatReviewComment(review, { issueRef: issue.ref, prUrl, attempt: runRow.attempt });
      const tolerate = async (what: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.emit({ type: "error", message: `${what} failed: ${msg}` });
          ctx.log.warn(`${what} failed`, { run: runRow.id, error: msg });
        }
      };
      await tolerate("posting review PR comment", () =>
        (deps.postPrComment ?? ghPrComment)({ dir, prUrl, body: comment }),
      );
      await tolerate("posting review issue comment", () => ctx.api.addComment(issue.ref, { body: comment }));
      if (review.verdict === "request_changes") {
        // Failing the run makes the API requeue the issue to `todo` and bump its attempt count;
        // the feedback is on the issue (comment above) for the next attempt's prompt.
        return {
          status: "failed",
          error: `reviewer requested changes: ${(review.feedback ?? "see review comment").slice(0, 2000)}`,
          usage,
          branch,
          prUrl,
        };
      }
      const wantsMerge = review.verdict === "approve" && (deps.autoMerge ?? config.autoMerge);
      // Interim guard until PM-25's risk classifier: only issues the owner/planner marked
      // low-risk auto-merge. Everything else waits in review for a human/agent decision.
      if (wantsMerge && issue.riskLevel !== "low") {
        step(`reviewer approved; not auto-merging ${issue.riskLevel}-risk issue (needs a human merge)`, {
          prUrl,
        });
      } else if (wantsMerge) {
        step("reviewer approved; enabling auto-merge", { prUrl });
        // A merge failure must not fail the (reviewed, approved) run: leave the PR for a human.
        await tolerate("auto-merge", () => (deps.mergePr ?? ghMergePr)({ dir, prUrl }));
      }
    }
    return { status: "succeeded", summary: agent.summary, prUrl, branch, usage };
  } finally {
    // 7. Always clean up the worktree (the pushed branch lives on in the remote / PR).
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: repo }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await exec("git", ["branch", "-D", branch], { cwd: repo }).catch(() => {});
    await exec("git", ["worktree", "prune"], { cwd: repo }).catch(() => {});
  }
}
