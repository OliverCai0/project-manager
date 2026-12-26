/**
 * PR keeper (PM-62).
 *
 * The runner only tries to merge a PR once, right after its own run opens it. When another PR
 * merges first, an older open PR goes BEHIND or CONFLICTING and used to sit there forever —
 * counting against PM_MAX_OPEN_PRS and blocking new work while the owner is away (seen with #48,
 * 2026-12-26). This isolated loop (like the preview sweep, PM-45) periodically revisits every
 * open PR whose head branch is `agent/*` and keeps it mergeable:
 *
 *  - BEHIND, no conflicts: `gh pr update-branch` so CI re-runs against the new base.
 *  - CONFLICTING: merge the base into a fresh worktree on the PR branch. If that itself produces
 *    conflicts, a focused Claude agent resolves them (same tool policy as a normal run); success
 *    is verified independently (no conflict markers left, no files touched outside the
 *    conflicting set), then the protected-path check and validation ladder run exactly like a
 *    normal run, and the merge commit is pushed (never forced). Max 2 resolution attempts per PR
 *    head (keyed by head sha) — after that the keeper gives up, comments the conflicting files on
 *    the PR, and labels the issue `needs-owner` (PM-55 alerts on that label).
 *  - Green, reviewer-approved (reusing the PM-26 "Reviewer verdict: APPROVED" comment marker) and
 *    deterministically low-risk (PM-25's classifyRisk): squash-merged with `--match-head-commit`
 *    (so a push between the check and the merge can't silently merge the wrong commit), then the
 *    issue moves to done. Never merges anything that isn't low-risk.
 *
 * Runs only between coding runs (isCodingRunActive, PM-40) so it never competes for memory.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Issue, RunUsage } from "@pm/sdk";
import { sleep } from "./backoff";
import { isCodingRunActive as defaultIsCodingRunActive } from "./llm/active-run-tracker";
import type { Logger, RunnerApi } from "./types";
import { exec, run, sanitizedEnv } from "./workspace/exec";
import { DEFAULT_VALIDATION, removeTurboCaches, VALIDATION_ENV } from "./workspace/pipeline";
import { type ChangedFile, parseNameStatus, protectedViolations } from "./workspace/protected";
import { classifyRisk, parseNumstat } from "./workspace/risk";

/** Must match packages/api/src/services/alerts.ts's NEEDS_OWNER_LABEL (PM-55). Duplicated here
 *  because @pm/api is a devDependency of the runner, not a production one. */
export const NEEDS_OWNER_LABEL = "needs-owner";

export const MAX_CONFLICT_ATTEMPTS = 2;

export interface KeeperPr {
  number: number;
  url: string;
  /** Head branch; only `agent/*` PRs are ever passed to the keeper. */
  branch: string;
  headSha: string;
  baseBranch: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** BEHIND | BLOCKED | CLEAN | DIRTY | DRAFT | HAS_HOOKS | UNKNOWN | UNSTABLE (GitHub's enum). */
  mergeStateStatus: string;
  reviewDecision: string | null;
  checksState: "success" | "pending" | "failure" | "none";
  labels: string[];
  comments: { body: string }[];
}

export interface KeeperGitHubClient {
  /** Open PRs whose head branch starts with `agent/`. */
  listOpenAgentPrs(): Promise<KeeperPr[]>;
  updateBranch(pr: Pick<KeeperPr, "number">): Promise<void>;
  /** Squash-merge, pinned to the PR's current head sha (never merges a commit it didn't check). */
  mergeSquash(pr: Pick<KeeperPr, "number" | "headSha">): Promise<void>;
  comment(pr: Pick<KeeperPr, "number">, body: string): Promise<void>;
}

export type ResolveConflicts = (opts: {
  dir: string;
  issueRef: string;
  prNumber: number;
  conflictFiles: string[];
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; error?: string; usage?: RunUsage }>;

export interface KeeperDeps {
  github: KeeperGitHubClient;
  api: Pick<RunnerApi, "getIssue" | "updateIssue" | "addComment" | "listRuns" | "addRunUsage">;
  log: Logger;
  /** Local checkout `git worktree add` runs against (same one the pipeline uses). */
  repo: string;
  workRoot: string;
  remote?: string;
  /** Resolution attempts per `<pr number>:<head sha>`; persists across ticks (owned by the caller). */
  attempts: Map<string, number>;
  resolveConflicts: ResolveConflicts;
  validate?: { cmd: string; args: string[] }[];
  validateTimeoutMs?: number;
  /** Pushes the resolved merge commit. Default: plain `git push <remote> <branch>` — never forced. */
  push?: (opts: { dir: string; branch: string; remote: string; signal?: AbortSignal }) => Promise<void>;
  signal?: AbortSignal;
  /**
   * Called right after a squash-merge (PM-68): the merged PR's preview is now deletable
   * regardless of age, so the preview sweep is run immediately instead of waiting out its
   * interval. Never thrown from — a failure here must not undo the merge.
   */
  onMerged?: () => Promise<void>;
}

/** `agent/<ref-lower>-<run-id-prefix>` → `<REF>` (see workspace/pipeline.ts's branchName). */
export function issueRefFromBranch(branch: string): string | null {
  const m = /^agent\/([a-z][a-z0-9]*-\d+)-[0-9a-f]{6,}$/i.exec(branch);
  return m?.[1] ? m[1].toUpperCase() : null;
}

const VERDICT_MARKERS: [RegExp, "approve" | "request_changes" | "error"][] = [
  [/Reviewer verdict: APPROVED/, "approve"],
  [/Reviewer verdict: CHANGES REQUESTED/, "request_changes"],
  [/Reviewer verdict: REVIEW FAILED/, "error"],
];

/** Reuses the PM-26 reviewer's PR comment marker (workspace/pipeline.ts's formatReviewComment)
 *  instead of a separate persisted approval: the LATEST verdict comment wins, so a later
 *  "request changes" (or a fresh approval after another attempt) is always re-checked. */
export function getReviewVerdict(
  comments: { body: string }[],
): "approve" | "request_changes" | "error" | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i]?.body ?? "";
    for (const [re, verdict] of VERDICT_MARKERS) if (re.test(body)) return verdict;
  }
  return null;
}

function hasConflictMarkers(content: string): boolean {
  return /^<{7} |^={7}$|^>{7} /m.test(content);
}

/** Paths touched per `git status --porcelain=v1` (handles `R  old -> new` rename lines too). */
function porcelainPaths(porcelain: string): Set<string> {
  const paths = porcelain
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean)
    .flatMap((p) => (p.includes(" -> ") ? p.split(" -> ") : [p]))
    .map((p) => p.replace(/^"|"$/g, ""));
  return new Set(paths);
}

async function alertOwner(
  pr: KeeperPr,
  issueRef: string,
  conflictFiles: string[],
  reason: string,
  deps: KeeperDeps,
): Promise<void> {
  const body = [
    `**PR keeper could not resolve this merge conflict after ${MAX_CONFLICT_ATTEMPTS} attempts**`,
    reason,
    conflictFiles.length ? `Conflicting files:\n${conflictFiles.map((f) => `- ${f}`).join("\n")}` : "",
    "A human needs to resolve this merge by hand.",
    "🤖 Project Manager runner (PM-62 PR keeper)",
  ]
    .filter(Boolean)
    .join("\n\n");
  try {
    await deps.github.comment(pr, body);
  } catch (err) {
    deps.log.warn("pr-keeper: failed to comment on PR", {
      pr: pr.number,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const issue = await deps.api.getIssue(issueRef);
    if (!issue.labels.includes(NEEDS_OWNER_LABEL)) {
      await deps.api.updateIssue(issueRef, { labels: [...issue.labels, NEEDS_OWNER_LABEL] });
    }
  } catch (err) {
    deps.log.warn("pr-keeper: failed to label issue needs-owner", {
      pr: pr.number,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  deps.log.warn("pr-keeper: gave up on conflicting PR; alerted the owner", {
    pr: pr.number,
    issueRef,
    reason,
  });
}

export async function defaultPush(opts: {
  dir: string;
  branch: string;
  remote: string;
  signal?: AbortSignal;
}): Promise<void> {
  await run("git", ["push", opts.remote, opts.branch], opts.dir, opts.signal);
}

async function handleConflict(pr: KeeperPr, issueRef: string, deps: KeeperDeps): Promise<void> {
  const key = `${pr.number}:${pr.headSha}`;
  const priorAttempts = deps.attempts.get(key) ?? 0;
  if (priorAttempts >= MAX_CONFLICT_ATTEMPTS) return; // already gave up on this head

  const remote = deps.remote ?? "origin";
  const dir = join(deps.workRoot, `pr-keeper-${pr.number}`);
  let conflictFiles: string[] = [];

  const giveUp = async (reason: string) => {
    await exec("git", ["merge", "--abort"], { cwd: dir }).catch(() => {});
    const attemptNum = priorAttempts + 1;
    deps.attempts.set(key, attemptNum);
    deps.log.warn("pr-keeper: conflict resolution attempt failed", {
      pr: pr.number,
      attempt: attemptNum,
      reason,
    });
    if (attemptNum >= MAX_CONFLICT_ATTEMPTS) await alertOwner(pr, issueRef, conflictFiles, reason, deps);
  };

  // Cost was incurred whether or not the resolution succeeded, so this records usage regardless
  // (PM-66); the run that opened the PR has already finished, so this merges into its totals
  // rather than reopening it. Best-effort: a lookup/record failure must never block the keeper.
  const recordUsage = async (usage: RunUsage | undefined) => {
    if (!usage) return;
    try {
      const runs = await deps.api.listRuns({ issueRef, limit: 10 });
      const run = runs.find((r) => r.branch === pr.branch);
      if (!run) {
        deps.log.warn("pr-keeper: could not find the run that opened this PR to record usage", {
          pr: pr.number,
          issueRef,
        });
        return;
      }
      await deps.api.addRunUsage(run.id, usage);
    } catch (err) {
      deps.log.warn("pr-keeper: failed to record conflict-resolution usage", {
        pr: pr.number,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    await mkdir(deps.workRoot, { recursive: true });
    await run("git", ["fetch", remote, pr.branch], deps.repo, deps.signal);
    await run("git", ["fetch", remote, pr.baseBranch], deps.repo, deps.signal);
    await run(
      "git",
      ["worktree", "add", "-B", pr.branch, dir, `${remote}/${pr.branch}`],
      deps.repo,
      deps.signal,
    );

    const merge = await exec(
      "git",
      [
        "-c",
        "user.name=PM Agent",
        "-c",
        "user.email=agent@project-manager.invalid",
        "merge",
        "--no-edit",
        `${remote}/${pr.baseBranch}`,
      ],
      { cwd: dir, signal: deps.signal },
    );
    if (merge.code === 0) {
      // Clean merge: GitHub's cached mergeable state was stale, or the conflict resolved itself
      // (e.g. the base moved again). Push it and forget any prior attempts for this head.
      await (deps.push ?? defaultPush)({ dir, branch: pr.branch, remote, signal: deps.signal });
      deps.attempts.delete(key);
      deps.log.info("pr-keeper: merged base with no conflicts", { pr: pr.number });
      return;
    }

    conflictFiles = (await run("git", ["diff", "--name-only", "--diff-filter=U"], dir))
      .split("\n")
      .filter(Boolean);
    if (!conflictFiles.length) {
      await giveUp(`merge failed but reported no conflicting files: ${merge.tail.slice(-500)}`);
      return;
    }

    const before = porcelainPaths(await run("git", ["status", "--porcelain=v1"], dir));
    let resolved: { ok: boolean; error?: string; usage?: RunUsage };
    try {
      resolved = await deps.resolveConflicts({
        dir,
        issueRef,
        prNumber: pr.number,
        conflictFiles,
        signal: deps.signal,
      });
    } catch (err) {
      resolved = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    await recordUsage(resolved.usage);
    if (!resolved.ok) {
      await giveUp(resolved.error ?? "conflict-resolution agent reported failure");
      return;
    }

    const after = porcelainPaths(await run("git", ["status", "--porcelain=v1"], dir));
    const unrelated = [...after].filter((p) => !before.has(p) && !conflictFiles.includes(p));
    if (unrelated.length) {
      await giveUp(`agent made unrelated changes outside the conflicting files: ${unrelated.join(", ")}`);
      return;
    }

    const stillConflicted: string[] = [];
    for (const f of conflictFiles) {
      const content = await readFile(join(dir, f), "utf8").catch(() => "");
      if (hasConflictMarkers(content)) stillConflicted.push(f);
    }
    if (stillConflicted.length) {
      await giveUp(`conflict markers remain in: ${stillConflicted.join(", ")}`);
      return;
    }

    await run("git", ["add", "-A"], dir);
    const changed: ChangedFile[] = parseNameStatus(
      await run("git", ["diff", "--cached", "--name-status"], dir),
    );
    const issue = await deps.api.getIssue(issueRef);
    const violations = protectedViolations(changed, issue.labels);
    if (violations.length) {
      await giveUp(`protected paths modified without the allow-protected label: ${violations.join(", ")}`);
      return;
    }

    const dirty = (await exec("git", ["diff", "--cached", "--quiet"], { cwd: dir })).code !== 0;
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
          `Merge ${pr.baseBranch} into ${pr.branch}, resolving conflicts`,
        ],
        dir,
      );
    }

    await removeTurboCaches(dir);
    for (const { cmd, args } of deps.validate ?? DEFAULT_VALIDATION) {
      const r = await exec(cmd, args, {
        cwd: dir,
        env: sanitizedEnv(VALIDATION_ENV),
        signal: deps.signal,
        timeoutMs: deps.validateTimeoutMs ?? 20 * 60_000,
      });
      if (r.code !== 0) {
        await giveUp(`validation failed: ${cmd} ${args.join(" ")} (exit ${r.code})`);
        return;
      }
    }

    await (deps.push ?? defaultPush)({ dir, branch: pr.branch, remote, signal: deps.signal });
    deps.attempts.delete(key);
    deps.log.info("pr-keeper: resolved merge conflict and pushed", {
      pr: pr.number,
      attempt: priorAttempts + 1,
    });
  } finally {
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: deps.repo }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await exec("git", ["branch", "-D", pr.branch], { cwd: deps.repo }).catch(() => {});
    await exec("git", ["worktree", "prune"], { cwd: deps.repo }).catch(() => {});
  }
}

/** Same gate as the in-run auto-merge (PM-25): approved + green + deterministically low-risk. */
async function maybeMerge(pr: KeeperPr, issueRef: string, deps: KeeperDeps): Promise<void> {
  if (pr.mergeable !== "MERGEABLE") return;
  if (pr.mergeStateStatus === "DRAFT" || pr.mergeStateStatus === "BLOCKED") return;
  if (getReviewVerdict(pr.comments) !== "approve") return;
  if (pr.checksState !== "success") return;

  let issue: Issue;
  try {
    issue = await deps.api.getIssue(issueRef);
  } catch (err) {
    deps.log.warn("pr-keeper: could not load issue for merge decision", {
      pr: pr.number,
      issueRef,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (issue.state === "done" || issue.state === "cancelled") return;

  const remote = deps.remote ?? "origin";
  let files: ChangedFile[];
  let linesChanged: number;
  try {
    await run("git", ["fetch", remote, pr.branch], deps.repo, deps.signal);
    await run("git", ["fetch", remote, pr.baseBranch], deps.repo, deps.signal);
    const range = `${remote}/${pr.baseBranch}...${remote}/${pr.branch}`;
    files = parseNameStatus(await run("git", ["diff", "--name-status", range], deps.repo, deps.signal));
    linesChanged = parseNumstat(await run("git", ["diff", "--numstat", range], deps.repo, deps.signal));
  } catch (err) {
    deps.log.warn("pr-keeper: could not diff PR for the risk check", {
      pr: pr.number,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const risk = classifyRisk({ files, linesChanged, issueRiskLevel: issue.riskLevel });
  if (!risk.low) {
    deps.log.info("pr-keeper: not auto-merging; not low-risk", { pr: pr.number, reasons: risk.reasons });
    return;
  }

  try {
    await deps.github.mergeSquash(pr);
  } catch (err) {
    deps.log.warn("pr-keeper: squash-merge failed", {
      pr: pr.number,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (deps.onMerged) {
    await deps.onMerged().catch((err: unknown) => {
      deps.log.warn("pr-keeper: post-merge preview sweep failed", {
        pr: pr.number,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  await deps.api.updateIssue(issueRef, { state: "done" }).catch((err: unknown) => {
    deps.log.warn("pr-keeper: merged but failed to move the issue to done", {
      pr: pr.number,
      issueRef,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  await deps.api
    .addComment(issueRef, {
      body: `**Auto-merged by the PR keeper ✅** — ${pr.url} was reviewer-approved, low-risk and green. ${issueRef} → done.\n\n🤖 Project Manager runner (PM-62 PR keeper, reusing the PM-25 gate)`,
    })
    .catch(() => {});
  deps.log.info("pr-keeper: squash-merged", { pr: pr.number, issueRef });
}

async function handlePr(pr: KeeperPr, deps: KeeperDeps): Promise<void> {
  const issueRef = issueRefFromBranch(pr.branch);
  if (!issueRef) {
    deps.log.warn("pr-keeper: could not map PR branch to an issue ref; skipping", {
      pr: pr.number,
      branch: pr.branch,
    });
    return;
  }
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
    await handleConflict(pr, issueRef, deps);
    return;
  }
  if (pr.mergeStateStatus === "BEHIND") {
    await deps.github.updateBranch(pr);
    deps.log.info("pr-keeper: requested branch update", { pr: pr.number, branch: pr.branch });
    return;
  }
  await maybeMerge(pr, issueRef, deps);
}

/** One sweep over every open `agent/*` PR. Never throws — one bad PR must not stop the rest. */
export async function keepPrsOnce(deps: KeeperDeps): Promise<void> {
  const prs = await deps.github.listOpenAgentPrs();
  for (const pr of prs) {
    try {
      await handlePr(pr, deps);
    } catch (err) {
      deps.log.warn("pr-keeper: error handling PR", {
        pr: pr.number,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Periodic keeper loop; never throws (a broken sweep must not take the runner down). Skips a
 * tick entirely while a coding run is active (PM-40's isCodingRunActive) so it never competes
 * for memory with `claude -p` / the validation ladder.
 */
export async function runPrKeeperLoop(opts: {
  intervalMs: number;
  signal: AbortSignal;
  log: Logger;
  tick: () => Promise<void>;
  isCodingRunActive?: () => boolean;
}): Promise<void> {
  const isActive = opts.isCodingRunActive ?? defaultIsCodingRunActive;
  let lastError: string | null = null;
  while (!opts.signal.aborted) {
    if (isActive()) {
      await sleep(opts.intervalMs, opts.signal);
      continue;
    }
    try {
      await opts.tick();
      if (lastError) opts.log.info("pr keeper recovered");
      lastError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== lastError) opts.log.warn("pr keeper failed", { error: msg });
      lastError = msg;
    }
    await sleep(opts.intervalMs, opts.signal);
  }
}
