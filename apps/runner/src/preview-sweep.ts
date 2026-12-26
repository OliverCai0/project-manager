/**
 * Preview-deployment hygiene (PM-45, PM-68).
 *
 * Incident 2026-12-18: Vercel keeps preview deployments forever on the Hobby plan, and the
 * Vercel-managed Neon integration only frees a preview's Neon branch when *every* deployment for
 * that git branch is deleted. Previews of merged/closed PRs therefore exhausted the Neon branch
 * cap and every new preview failed to provision — which also meant the required "Preview critical
 * tests" status never ran and sat pending forever.
 *
 * Incident 2026-12-26: the min-age guard below (there to not race a just-closed/reopened PR) was
 * applied to every orphaned branch, including ones whose PR had been merged/closed hours ago. A
 * busy night of ~15 merges left many stale previews alive at once, hit the free plan's 10-branch
 * cap again, and every preview failed with "Resource provisioning failed". Fix: skip the min-age
 * guard once we positively know the branch is done for (its PR is merged/closed, or the branch
 * itself is gone) — it's kept only for branches that have never had a PR, where a push really
 * might be about to open one.
 *
 * This module provides:
 *  - sweepPreviews(): delete preview deployments whose git branch has no open PR. Previews whose
 *    branch is merged/closed/deleted are deleted immediately; previews whose branch has no PR yet
 *    are only deleted once old enough. Production deployments are never touched.
 *  - the same sweep posts a failing "Preview critical tests" commit status when the latest
 *    preview deployment for an open PR's head commit errored, so the PR shows a red check
 *    instead of an eternally pending one.
 *  - and reports every "Resource provisioning failed" preview (the branch-limit symptom) so the
 *    runner can surface it as an owner alert (PM-55) via its next heartbeat.
 *  - openAgentPrGate(): a claim gate so the runner stops taking new work while too many agent
 *    PRs are already open (a review backlog silently consumes preview/Neon capacity).
 *
 * All external effects go through the injectable VercelClient / GitHubClient interfaces; the
 * real implementations (Vercel REST API + `gh` CLI) live in preview-clients.ts.
 */
import { sleep } from "./backoff";
import type { Logger } from "./types";

export const PREVIEW_STATUS_CONTEXT = "Preview critical tests";
/** Don't delete previews younger than this, so a just-closed/reopened PR isn't raced. */
export const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;
/** Substring Vercel uses for the free-tier Neon branch cap exhaustion (PM-68). */
export const PROVISIONING_FAILED_MARKER = "Resource provisioning failed";

export interface PreviewDeployment {
  /** Vercel deployment id (uid). */
  id: string;
  url: string;
  /** READY | ERROR | BUILDING | QUEUED | CANCELED | INITIALIZING */
  state: string;
  /** "production" | "preview" | unknown. Only "preview" is ever eligible for deletion. */
  target: string | null;
  /** Git branch (meta.githubCommitRef), if known. */
  branch: string | null;
  /** Git commit sha (meta.githubCommitSha), if known. */
  sha: string | null;
  /** Creation time, ms since epoch. */
  createdAt: number;
  /** Vercel's error message when state is ERROR (e.g. "Resource provisioning failed"). */
  errorMessage?: string;
  /** Link to the deployment in the Vercel dashboard (used as the status target_url). */
  inspectorUrl?: string;
}

export interface VercelClient {
  /** Recent deployments for the project, any target/state. */
  listDeployments(): Promise<PreviewDeployment[]>;
  deleteDeployment(d: Pick<PreviewDeployment, "id" | "url">): Promise<void>;
}

export interface OpenPr {
  number: number;
  branch: string;
  headSha: string;
  /**
   * True only when the PR's head branch lives in this repo (not a fork). The repo is public, so
   * fork PRs are untrusted input: never counted, kept alive, or given statuses (PM-65).
   */
  sameRepo?: boolean;
  /** GitHub login that opened the PR. */
  author?: string;
}

export interface ClosedPr {
  branch: string;
  /** GitHub's non-open PR states. */
  state: "MERGED" | "CLOSED";
  /** Same provenance caveat as OpenPr (PM-65). */
  sameRepo?: boolean;
}

export interface GitHubClient {
  listOpenPrs(): Promise<OpenPr[]>;
  /** Recently merged/closed PRs (PM-68): their previews skip the min-age guard. */
  listClosedPrs(): Promise<ClosedPr[]>;
  /** True when `branch` still exists in the remote (PM-68: a deleted branch is just as done-for
   *  as a merged/closed PR, even if we never saw the PR itself). */
  branchExists(branch: string): Promise<boolean>;
  /** Current state of the given commit-status context on the sha, or null if never set. */
  getStatus(sha: string, context: string): Promise<string | null>;
  setCommitStatus(opts: {
    sha: string;
    state: "failure" | "success" | "pending" | "error";
    context: string;
    description: string;
    targetUrl?: string;
  }): Promise<void>;
}

export interface SweepResult {
  deleted: PreviewDeployment[];
  /** Failing "Preview critical tests" statuses posted this sweep. */
  statuses: { prNumber: number; sha: string; description: string }[];
  /** Previews seen in ERROR with the Neon-branch-limit symptom this sweep (PM-68/PM-55). */
  provisioningFailures: { branch: string | null; message: string }[];
}

export async function sweepPreviews(opts: {
  vercel: VercelClient;
  github: GitHubClient;
  log: Logger;
  minAgeMs?: number;
  /** Injectable clock for tests. */
  now?: number;
}): Promise<SweepResult> {
  const { vercel, github, log } = opts;
  const now = opts.now ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const result: SweepResult = { deleted: [], statuses: [], provisioningFailures: [] };

  // Fork PRs (or unknown provenance) are ignored entirely — fail closed (PM-65).
  const prs = (await github.listOpenPrs()).filter((p) => p.sameRepo === true);
  const openBranches = new Set(prs.map((p) => p.branch));
  const closedBranches = new Set(
    (await github.listClosedPrs()).filter((p) => p.sameRepo !== false).map((p) => p.branch),
  );
  const deployments = await vercel.listDeployments();
  // Only ever act on deployments Vercel itself marks as previews; production and anything with
  // an unknown target is left alone.
  const previews = deployments.filter((d) => d.target === "preview");

  // Memoized per branch: a broken branchExists() check fails safe by assuming the branch still
  // exists, which just falls back to the ordinary min-age guard instead of an early delete.
  const branchExistsCache = new Map<string, Promise<boolean>>();
  const branchExists = (branch: string): Promise<boolean> => {
    let p = branchExistsCache.get(branch);
    if (!p) {
      p = github.branchExists(branch).catch(() => true);
      branchExistsCache.set(branch, p);
    }
    return p;
  };

  // 1. Delete previews whose branch has no open PR (frees the preview's Neon branch). A branch
  // we positively know is done for (merged/closed PR, or the branch itself is gone) is deleted
  // regardless of age; a branch that's simply never had a PR yet keeps the min-age guard, since a
  // push may be about to open one (PM-68).
  for (const d of previews) {
    const branch = d.branch;
    if (branch && openBranches.has(branch)) continue; // has an open PR; never delete
    let deleteNow: boolean;
    if (!branch) {
      deleteNow = now - d.createdAt > minAgeMs;
    } else if (closedBranches.has(branch)) {
      deleteNow = true;
    } else if (!(await branchExists(branch))) {
      deleteNow = true;
    } else {
      deleteNow = now - d.createdAt > minAgeMs;
    }
    if (!deleteNow) continue;
    try {
      await vercel.deleteDeployment(d);
      result.deleted.push(d);
      log.info("deleted stale preview deployment", {
        url: d.url,
        branch: d.branch,
        state: d.state,
        ageHours: Math.round((now - d.createdAt) / 36e5),
      });
    } catch (err) {
      log.warn("failed to delete preview deployment", {
        url: d.url,
        branch: d.branch,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 1b. Report every provisioning failure (the free-tier Neon branch cap symptom) regardless of
  // whether its preview was just deleted, so the owner finds out even if deletion alone doesn't
  // immediately clear the backlog (PM-55/PM-68).
  for (const d of previews) {
    if (d.state !== "ERROR" || !d.errorMessage?.includes(PROVISIONING_FAILED_MARKER)) continue;
    result.provisioningFailures.push({
      branch: d.branch,
      message: `Preview deployment errored: ${d.errorMessage} (branch ${d.branch ?? "unknown"}) — likely the Neon free-tier branch limit`,
    });
  }

  // 2. Surface provisioning failures: when the latest preview for an open PR's head commit
  // errored, the preview workflow never fires, so the required status would sit pending forever.
  for (const pr of prs) {
    const forHead = previews.filter((d) => d.sha === pr.headSha);
    if (!forHead.length) continue;
    const latest = forHead.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
    if (latest.state !== "ERROR") continue;
    try {
      const current = await github.getStatus(pr.headSha, PREVIEW_STATUS_CONTEXT);
      // "failure" → already reported; "success" → a passed run shouldn't be clobbered by a
      // later errored redeploy of the same commit. Pending/unset is what we're here to fix.
      if (current === "failure" || current === "success") continue;
      const description = `Preview deployment errored: ${latest.errorMessage ?? "unknown error"}`.slice(
        0,
        140,
      );
      await github.setCommitStatus({
        sha: pr.headSha,
        state: "failure",
        context: PREVIEW_STATUS_CONTEXT,
        description,
        targetUrl: latest.inspectorUrl,
      });
      result.statuses.push({ prNumber: pr.number, sha: pr.headSha, description });
      log.info("posted failing preview status for errored deployment", {
        pr: pr.number,
        sha: pr.headSha,
        url: latest.url,
        error: latest.errorMessage,
      });
    } catch (err) {
      log.warn("failed to report errored preview deployment", {
        pr: pr.number,
        sha: pr.headSha,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

/** Periodic sweep; never throws (a broken sweep must not take the runner down). */
export async function runPreviewSweepLoop(opts: {
  intervalMs: number;
  signal: AbortSignal;
  log: Logger;
  sweep: () => Promise<SweepResult>;
}): Promise<void> {
  let lastError: string | null = null;
  while (!opts.signal.aborted) {
    try {
      await opts.sweep();
      if (lastError) opts.log.info("preview sweep recovered");
      lastError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== lastError) opts.log.warn("preview sweep failed", { error: msg });
      lastError = msg;
    }
    await sleep(opts.intervalMs, opts.signal);
  }
}

/**
 * Runs the sweep once, outside the periodic loop, and never throws (PM-68): called right after a
 * merge (by the runner's own pipeline or the PR keeper) so a merged PR's preview — now deletable
 * regardless of age — is freed immediately instead of waiting out the rest of the interval.
 */
export async function triggerPreviewSweep(opts: {
  sweep: () => Promise<SweepResult>;
  log: Logger;
}): Promise<void> {
  try {
    await opts.sweep();
  } catch (err) {
    opts.log.warn("post-merge preview sweep failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Claim gate (PM-45): while `count()` (open agent PRs) is at or above the cap, returns the
 * reason not to claim; the runner loop already logs a changed reason exactly once. Fails open —
 * a broken count must not stall the runner.
 */
export function openAgentPrGate(opts: {
  max: number;
  count: () => Promise<number>;
  log?: Logger;
}): () => Promise<string | null> {
  return async () => {
    if (opts.max <= 0) return null;
    let n: number;
    try {
      n = await opts.count();
    } catch (err) {
      opts.log?.warn("could not count open agent PRs; claiming anyway", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (n < opts.max) return null;
    return `${n} open agent PRs ≥ cap ${opts.max} (PM_MAX_OPEN_PRS); waiting for the review backlog to drain`;
  };
}
