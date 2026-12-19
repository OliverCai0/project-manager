/**
 * The work pipeline every agent run goes through. The agent step is pluggable (PM-15: Claude Code);
 * everything around it is enforced by the runner, not trusted to the agent:
 *
 *   worktree (fresh branch from origin/<base>) → agent → safe auto-format fix → commit
 *   → protected-path check → validation ladder (runner-executed) → push → PR → review gate (PM-26)
 *   → auto-merge gate (PM-25) → cleanup (always)
 *
 * The review gate is a separate read-only reviewer whose verdict is posted on the PR and the
 * issue. "Request changes" fails the run — the API then requeues the issue to `todo` and
 * increments its attempt count — and auto-merge only ever happens on an explicit approval.
 *
 * The auto-merge gate (PM-25) then squash-merges only when the change is deterministically
 * low-risk (see workspace/risk.ts) AND the PR's checks are green, moving the issue to done; a
 * post-merge production smoke failure opens an automatic revert PR. Anything else leaves the
 * issue in review with a comment explaining why.
 *
 * A run that fails after the agent produced changes (commit/protected-path/validation) pushes
 * the work to a disposable `failed/<ref>-<run>` branch and links it on the issue, instead of the
 * worktree cleanup silently discarding it (PM-49) — except when the failure is secrets-shaped
 * (a gitleaks-rejected commit, or an `.env*` protected-path violation), which is never preserved.
 * Review-gate failures need no extra preservation: the PR branch is already pushed and durable.
 */
import type { Dirent } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { RunUsage } from "@pm/sdk";
import { sleep } from "../backoff";
import { isInfraError } from "../outcome";
import { RESOURCE_LIMIT_ENV } from "../resources";
import type { ExecutionResult, RunContext } from "../types";
import { exec, run, sanitizedEnv } from "./exec";
import { type ChangedFile, parseNameStatus, protectedViolations } from "./protected";
import { classifyRisk, parseNumstat } from "./risk";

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
  /**
   * Runs biome's SAFE auto-fixes (never `--unsafe`) on the changed files before the runner
   * commits (PM-49): the agent may forget to run `pnpm format`, and fixing nits here keeps the
   * pre-commit hook's own `biome check --staged` from rejecting an otherwise-good run. This is
   * best-effort — any failure is logged and ignored; a real (unfixable) lint error still fails
   * validation exactly as before. Default: `pnpm exec biome check --write`.
   */
  formatFix?: (opts: {
    dir: string;
    files: string[];
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; tail?: string }>;
  /**
   * Pushes the current `HEAD` to a disposable `failed/<ref>-<run>` branch (no PR) so a failed
   * run's work survives worktree cleanup (PM-49). Default: `git push`.
   */
  pushFailedBranch?: (opts: { dir: string; remote: string; failedBranch: string }) => Promise<void>;
  /** Web URL for a pushed branch, used in the "work preserved" issue comment. Default: `gh repo view`. */
  branchWebUrl?: (opts: { dir: string; branch: string }) => Promise<string>;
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
  /**
   * Waits for the PR's checks to finish; returns null when all green, else why not.
   * Default: `gh pr checks --watch --fail-fast`. No/zero checks is treated as not green.
   */
  waitForChecks?: (opts: { dir: string; prUrl: string; signal?: AbortSignal }) => Promise<string | null>;
  /** Squash-merges a green, low-risk PR. Default: `gh pr merge --squash`. */
  mergePr?: (opts: { dir: string; prUrl: string }) => Promise<void>;
  /**
   * Production smoke check run after the merge; returns null when healthy, else the problem.
   * Default: poll `<apiUrl>/api/v1/health` after letting the production deploy roll out.
   */
  smokeCheck?: (opts: { prUrl: string; signal?: AbortSignal }) => Promise<string | null>;
  /** Opens a revert PR for the (merged) PR and returns its URL. Default uses git + `gh`. */
  openRevertPr?: (opts: {
    dir: string;
    prUrl: string;
    remote: string;
    base: string;
    title: string;
    reason: string;
  }) => Promise<string>;
  /** Auto-merge reviewer-approved PRs (falls back to config.autoMerge). */
  autoMerge?: boolean;
  baseBranch?: string;
  remote?: string;
  validateTimeoutMs?: number;
  checksTimeoutMs?: number;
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

/** Disposable branch a failed run's work is preserved on (PM-49) — never gets a PR. */
export function failedBranchName(issueRef: string, runId: string): string {
  return `failed/${issueRef.toLowerCase()}-${runId.slice(0, 8)}`;
}

async function pnpmBiomeFormatFix(opts: {
  dir: string;
  files: string[];
  signal?: AbortSignal;
}): Promise<{ ok: boolean; tail?: string }> {
  const r = await exec(
    "pnpm",
    ["exec", "biome", "check", "--write", "--no-errors-on-unmatched", ...opts.files],
    {
      cwd: opts.dir,
      env: sanitizedEnv(),
      signal: opts.signal,
      timeoutMs: 2 * 60_000,
    },
  );
  return { ok: r.code === 0, tail: r.tail };
}

async function ghPushFailedBranch(opts: {
  dir: string;
  remote: string;
  failedBranch: string;
}): Promise<void> {
  await run("git", ["push", opts.remote, `HEAD:refs/heads/${opts.failedBranch}`], opts.dir);
}

async function ghBranchWebUrl(opts: { dir: string; branch: string }): Promise<string> {
  const nameWithOwner = await run(
    "gh",
    ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
    opts.dir,
  );
  return `https://github.com/${nameWithOwner}/tree/${opts.branch}`;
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

/** The merge only happens after waitForChecks reported green, so merge immediately (no --auto). */
async function ghMergePr(opts: { dir: string; prUrl: string }) {
  await run("gh", ["pr", "merge", opts.prUrl, "--squash"], opts.dir);
}

function ghWaitForChecks(timeoutMs: number) {
  return async (opts: { dir: string; prUrl: string; signal?: AbortSignal }): Promise<string | null> => {
    // --fail-fast exits as soon as one required check fails; any non-zero exit (failed check,
    // pending timeout, no checks reported) means "not green" and the PR waits for a human.
    const r = await exec("gh", ["pr", "checks", opts.prUrl, "--watch", "--fail-fast"], {
      cwd: opts.dir,
      signal: opts.signal,
      timeoutMs,
    });
    return r.code === 0 ? null : `\`gh pr checks --watch\` exit ${r.code}:\n${r.tail.slice(-1500)}`;
  };
}

/**
 * Best-effort production smoke: wait for the Vercel production deploy to roll out, then require
 * the public health endpoint to answer `{ ok: true }`. Tunables: PM_SMOKE_DELAY_MS, PM_SMOKE_ATTEMPTS.
 */
export function healthSmokeCheck(apiUrl: string) {
  return async (opts: { prUrl: string; signal?: AbortSignal }): Promise<string | null> => {
    const url = `${apiUrl.replace(/\/$/, "")}/api/v1/health`;
    const delayMs = Math.max(0, Number(process.env.PM_SMOKE_DELAY_MS ?? 3 * 60_000) || 0);
    const attempts = Math.max(1, Number(process.env.PM_SMOKE_ATTEMPTS ?? 3) || 3);
    await sleep(delayMs, opts.signal);
    let last = "";
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(15_000, opts.signal);
      if (opts.signal?.aborted) return "smoke check aborted";
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
        if (res.ok && body.ok === true) return null;
        last = `GET ${url} → ${res.status}${body.ok === true ? "" : " (ok !== true)"}`;
      } catch (err) {
        last = `GET ${url} failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return last || "health endpoint never answered";
  };
}

/** Revert the squash-merge commit on a fresh branch off the base and open a PR for it. */
async function ghRevertPr(opts: {
  dir: string;
  prUrl: string;
  remote: string;
  base: string;
  title: string;
  reason: string;
}): Promise<string> {
  const { dir } = opts;
  const sha = await run(
    "gh",
    ["pr", "view", opts.prUrl, "--json", "mergeCommit", "-q", ".mergeCommit.oid"],
    dir,
  );
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error(`could not resolve merge commit (got "${sha}")`);
  const branch = `revert/${sha.slice(0, 8)}`;
  await run("git", ["fetch", opts.remote, opts.base], dir);
  await run("git", ["switch", "-c", branch, `${opts.remote}/${opts.base}`], dir);
  await run(
    "git",
    [
      "-c",
      "user.name=PM Agent",
      "-c",
      "user.email=agent@project-manager.invalid",
      "revert",
      "--no-edit",
      sha,
    ],
    dir,
  );
  await run("git", ["push", "-u", opts.remote, branch], dir);
  return ghCreatePr({
    dir,
    branch,
    base: opts.base,
    title: `Revert: ${opts.title}`,
    body: `Automatic revert of ${opts.prUrl} (commit ${sha}).\n\n${opts.reason}\n\n🤖 Opened by the Project Manager runner (PM-25)`,
  });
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

  /**
   * Push the agent's (already committed) work to a disposable `failed/<ref>-<run>` branch and
   * link it on the issue, so the next attempt (or a human) can continue from it instead of the
   * worktree cleanup silently discarding it (PM-49). Never called for secrets-related failures —
   * callers must not invoke this when the failure involves a gitleaks finding or an `.env*`
   * protected-path violation, since that would publish secret-shaped content to the (public) remote.
   */
  const preserveFailedWork = async (error: string): Promise<void> => {
    const failedBranch = failedBranchName(issue.ref, runRow.id);
    try {
      await (deps.pushFailedBranch ?? ghPushFailedBranch)({ dir, remote, failedBranch });
    } catch (err) {
      ctx.log.warn("could not preserve failed branch", { run: runRow.id, error: String(err) });
      return;
    }
    let link = failedBranch;
    try {
      link = await (deps.branchWebUrl ?? ghBranchWebUrl)({ dir, branch: failedBranch });
    } catch {
      // No `gh` / not a GitHub remote — fall back to the bare branch name.
    }
    await ctx.api
      .addComment(issue.ref, {
        body: [
          `**Run failed** (attempt ${runRow.attempt}) — work preserved on branch \`${failedBranch}\`: ${link}`,
          `**Why:** ${error}`,
          "The next attempt (or a human) may continue from this branch instead of starting over.",
          "🤖 Project Manager runner",
        ].join("\n\n"),
      })
      .catch((err) =>
        ctx.log.warn("failed to comment preserved branch", { run: runRow.id, error: String(err) }),
      );
  };

  let usage: RunUsage | undefined;
  /** Set to "done" only after a successful auto-merge with a passing production smoke check. */
  let nextIssueState: ExecutionResult["nextIssueState"];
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
    if (!agent.ok) {
      const error = agent.error ?? "agent reported failure";
      // Transport errors, auth errors, rate/usage limits and stalls/timeouts are infrastructure
      // problems, not the agent's fault: cancel the run instead of failing it so the issue's
      // attempt count is untouched (PM-46).
      return { status: isInfraError(error) ? "cancelled" : "failed", error, usage, branch };
    }

    // 3. Stage everything (captures any commits the agent made itself, plus anything left
    // uncommitted), auto-fix safe formatting on whatever changed (PM-49), then commit.
    await run("git", ["add", "-A"], dir);
    const preFormatFiles = parseNameStatus(
      await run("git", ["diff", "--name-status", "--cached", `${remote}/${base}`], dir),
    )
      .filter((f) => f.status !== "D")
      .map((f) => f.path);
    if (preFormatFiles.length) {
      step("auto-fixing safe formatting issues", { files: preFormatFiles.length });
      const fix = await (deps.formatFix ?? pnpmBiomeFormatFix)({
        dir,
        files: preFormatFiles,
        signal: ctx.signal,
      }).catch((err) => ({ ok: false, tail: err instanceof Error ? err.message : String(err) }));
      ctx.emit({
        type: "status",
        message: fix.ok ? "biome auto-fix applied" : "biome auto-fix found issues it could not safely fix",
        data: { ok: fix.ok, tail: fix.tail?.slice(-2000) },
      });
      await run("git", ["add", "-A"], dir); // re-stage anything biome rewrote
    }
    const dirty = (await exec("git", ["diff", "--cached", "--quiet"], { cwd: dir })).code !== 0;
    const title = agent.title?.trim() || `${issue.ref}: ${issue.title}`;
    if (dirty) {
      try {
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
      } catch (err) {
        // The pre-commit hook is atomic: nothing was committed, so there is no new work to
        // preserve (never relevant for gitleaks rejections, which is exactly the point: a secret
        // never reaches even a disposable branch).
        return {
          status: "failed",
          error: `commit failed: ${err instanceof Error ? err.message : String(err)}`,
          usage,
          branch,
        };
      }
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
      const error = `protected paths modified without the allow-protected label: ${violations.join(", ")}`;
      // Never preserve a run that touched `.env*` — those violations are secrets-shaped by
      // definition, and the whole point of the carve-out is to keep them off even a disposable
      // branch on the (public) remote (PM-49).
      const secretsRelated = files.some((f) => /^\.env/.test(f.path));
      if (!secretsRelated) await preserveFailedWork(error);
      return { status: "failed", error, usage, branch };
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
        const error = `validation failed: ${label} (exit ${r.code})`;
        await preserveFailedWork(error);
        return { status: "failed", error, usage, branch };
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
      // Auto-merge gate (PM-25): approval + autoMerge on + deterministically low-risk + green
      // checks → squash-merge and the issue moves to done. Every other outcome leaves the issue
      // in review with a comment (on the PR and the issue) saying exactly why.
      const wantsMerge = review.verdict === "approve" && (deps.autoMerge ?? config.autoMerge);
      if (wantsMerge) {
        const notifyInReview = async (head: string, why: string, detail?: string) => {
          step(`not done: ${why}`, { prUrl });
          const body = [
            `${head} — ${issue.ref} stays in review (attempt ${runRow.attempt})`,
            `PR: ${prUrl}`,
            `**Why:** ${why}`,
            detail ?? "",
            "🤖 Project Manager runner (PM-25 auto-merge gate)",
          ]
            .filter(Boolean)
            .join("\n\n");
          await tolerate("posting merge-decision PR comment", () =>
            (deps.postPrComment ?? ghPrComment)({ dir, prUrl, body }),
          );
          await tolerate("posting merge-decision issue comment", () =>
            ctx.api.addComment(issue.ref, { body }),
          );
        };
        const risk = classifyRisk({
          files,
          linesChanged: parseNumstat(
            await run("git", ["diff", "--numstat", `${remote}/${base}...HEAD`], dir),
          ),
          issueRiskLevel: issue.riskLevel,
        });
        if (!risk.low) {
          await notifyInReview(
            "**Not auto-merged ⏸️**",
            "the change is not low-risk",
            `Risk assessment:\n${risk.reasons.map((r) => `- ${r}`).join("\n")}`,
          );
        } else {
          step("low-risk change; waiting for PR checks", { prUrl });
          const waitForChecks = deps.waitForChecks ?? ghWaitForChecks(deps.checksTimeoutMs ?? 30 * 60_000);
          const checksProblem = await waitForChecks({ dir, prUrl, signal: ctx.signal }).catch(
            (err: unknown) =>
              `waiting for checks errored: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (checksProblem) {
            await notifyInReview("**Not auto-merged ⏸️**", "required checks are not green", checksProblem);
          } else {
            let merged = false;
            try {
              await (deps.mergePr ?? ghMergePr)({ dir, prUrl });
              merged = true;
            } catch (err) {
              await notifyInReview(
                "**Not auto-merged ⏸️**",
                "the squash-merge failed",
                err instanceof Error ? err.message : String(err),
              );
            }
            if (merged) {
              step("squash-merged; running production smoke check", { prUrl });
              const smokeProblem = await (deps.smokeCheck ?? healthSmokeCheck(config.apiUrl))({
                prUrl,
                signal: ctx.signal,
              }).catch(
                (err: unknown) => `smoke check errored: ${err instanceof Error ? err.message : String(err)}`,
              );
              if (!smokeProblem) {
                nextIssueState = "done";
                step("production smoke passed; issue → done", { prUrl });
                await tolerate("posting auto-merge comment", () =>
                  ctx.api.addComment(issue.ref, {
                    body: `**Auto-merged ✅** — ${prUrl} was low-risk with green checks and the production smoke check passed. ${issue.ref} → done.\n\n🤖 Project Manager runner (PM-25 auto-merge gate)`,
                  }),
                );
              } else {
                step("production smoke FAILED; opening revert PR", { prUrl, problem: smokeProblem });
                let revertNote: string;
                try {
                  const revertUrl = await (deps.openRevertPr ?? ghRevertPr)({
                    dir,
                    prUrl,
                    remote,
                    base,
                    title,
                    reason: `Production smoke check failed after the merge: ${smokeProblem}`,
                  });
                  revertNote = `Automatic revert PR opened: ${revertUrl}`;
                } catch (err) {
                  revertNote = `⚠️ Could not open the revert PR (${err instanceof Error ? err.message : String(err)}) — revert ${prUrl} manually.`;
                }
                await notifyInReview(
                  "**Merged, but production smoke FAILED 🔥**",
                  `the production smoke check failed after the merge: ${smokeProblem}`,
                  revertNote,
                );
              }
            }
          }
        }
      }
    }
    return { status: "succeeded", summary: agent.summary, prUrl, branch, usage, nextIssueState };
  } finally {
    // 7. Always clean up the worktree (the pushed branch lives on in the remote / PR).
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: repo }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await exec("git", ["branch", "-D", branch], { cwd: repo }).catch(() => {});
    await exec("git", ["worktree", "prune"], { cwd: repo }).catch(() => {});
  }
}
