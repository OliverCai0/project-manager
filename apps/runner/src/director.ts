/**
 * Scheduled director/planner agent (PM-27): keeps the backlog moving without a human in the
 * loop. On each tick it reads docs/product, the board and recent runs, has Claude propose next
 * issues and re-prioritizations over the PM MCP server's *read-only* tools (`./llm/director-plan.ts`
 * — the model never writes anything itself), then this module applies the result deterministically:
 *
 *  - dedupes proposed issues against every existing issue's title (any state — a `done` or
 *    `cancelled` issue must never be recreated) before ever touching `createIssue`,
 *  - caps new issues at `maxNewIssuesPerRun` regardless of how many the model proposed,
 *  - computes the daily digest (shipped / blocked / needs-owner) purely from the board + recent
 *    run history, never from the model, and posts it on the MVP epic at most once per UTC day.
 */
import type { Issue, IssueDraft, RunUsage, RunWithIssue } from "@pm/sdk";
import { parseIssueRef, toCreateIssueInput } from "@pm/shared";
import { sleep } from "./backoff";
import type { Logger, RunnerApi } from "./types";

export interface DirectorPlan {
  newIssues: IssueDraft[];
  reprioritizations: { ref: string; priority: number }[];
  /** PM-66: logged, not persisted — the director isn't tied to a `runs` row. */
  usage?: RunUsage;
}

export interface DirectorDigest {
  shipped: string[];
  blocked: string[];
  needsOwner: string[];
}

const EPIC_LABEL = "epic";
const NEEDS_OWNER_LABEL = "needs-owner";
const CLOSED_STATES = new Set(["done", "cancelled"]);

/** Collapses whitespace/case/trailing punctuation so near-identical titles count as the same issue. */
export function normalizeTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "");
}

/**
 * Drops any proposed issue whose (normalized) title already exists on the board, in ANY state —
 * an issue that's `done` or `cancelled` must never be recreated — and drops duplicates within the
 * same proposed batch.
 */
export function dedupeNewIssues(existingTitles: Iterable<string>, drafts: IssueDraft[]): IssueDraft[] {
  const seen = new Set<string>();
  for (const t of existingTitles) seen.add(normalizeTitle(t));
  const kept: IssueDraft[] = [];
  for (const draft of drafts) {
    const key = normalizeTitle(draft.title);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(draft);
  }
  return kept;
}

/** Never more than `max` new issues per run, regardless of how many the model proposed. */
export function capNewIssues(drafts: IssueDraft[], max: number): IssueDraft[] {
  return max > 0 ? drafts.slice(0, max) : [];
}

/** The issue the daily digest is posted to: an explicit ref, else the open issue labeled "epic". */
export function findEpicIssue(issues: Issue[], epicRef?: string): Issue | null {
  if (epicRef) return issues.find((i) => i.ref === epicRef) ?? null;
  const epics = issues.filter((i) => i.labels.includes(EPIC_LABEL));
  return epics.find((i) => !CLOSED_STATES.has(i.state)) ?? epics[0] ?? null;
}

/**
 * Resolves a free-text dependency reference (a ref like "PM-12", or a title) against the given
 * issues — an exact ref match, else an exact case-insensitive title match. Mirrors the rule the
 * chat draft flow uses server-side (`findExistingIssueRef` in `services/chat.ts`).
 */
export function resolveDependencyRef(issues: Issue[], ref: string): Issue | null {
  if (parseIssueRef(ref)) {
    const byRef = issues.find((i) => i.ref === ref);
    if (byRef) return byRef;
  }
  const normalized = ref.trim().toLowerCase();
  return issues.find((i) => i.title.toLowerCase() === normalized) ?? null;
}

/**
 * Shipped/blocked/needs-owner, computed entirely from the board + recent run history — never
 * from the model, so the digest can't drift from what actually happened.
 */
export function computeDigest(
  issues: Pick<Issue, "ref" | "title" | "state" | "labels" | "attemptCount">[],
  recentRuns: Pick<RunWithIssue, "issueRef" | "issueTitle" | "status" | "finishedAt">[],
  opts: { now: number; windowMs: number },
): DirectorDigest {
  const since = opts.now - opts.windowMs;
  const shippedRefs = new Set<string>();
  const shipped: string[] = [];
  for (const run of recentRuns) {
    if (run.status !== "succeeded" || !run.finishedAt) continue;
    if (Date.parse(run.finishedAt) < since) continue;
    if (shippedRefs.has(run.issueRef)) continue;
    shippedRefs.add(run.issueRef);
    shipped.push(`${run.issueRef}: ${run.issueTitle}`);
  }
  const blocked = issues
    .filter((i) => i.state === "blocked")
    .map((i) => `${i.ref}: ${i.title} (attempt ${i.attemptCount})`);
  const needsOwner = issues
    .filter((i) => i.labels.includes(NEEDS_OWNER_LABEL))
    .map((i) => `${i.ref}: ${i.title}`);
  return { shipped, blocked, needsOwner };
}

/** Marks a digest comment so a later run (same day) can tell one already posted — idempotent. */
export const DIGEST_MARKER = "<!-- pm-director-digest -->";

function digestDateLabel(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function buildDigestComment(digest: DirectorDigest, now: number): string {
  const section = (label: string, items: string[]) =>
    `### ${label}\n${items.length ? items.map((i) => `- ${i}`).join("\n") : "_none_"}`;
  return [
    DIGEST_MARKER,
    `## Daily digest — ${digestDateLabel(now)}`,
    section("Shipped", digest.shipped),
    section("Blocked", digest.blocked),
    section("Needs owner", digest.needsOwner),
  ].join("\n\n");
}

export function hasDigestForToday(comments: { body: string }[], now: number): boolean {
  const header = `## Daily digest — ${digestDateLabel(now)}`;
  return comments.some((c) => c.body.includes(DIGEST_MARKER) && c.body.includes(header));
}

export interface DirectorPlanContext {
  appKey: string;
  issues: Issue[];
  recentRuns: RunWithIssue[];
}

export interface DirectorRunOptions {
  api: RunnerApi;
  appKey: string;
  /** Produces the creative part of the plan (new issues + reprioritizations). Injectable so the
   * orchestration below is testable without spawning Claude. */
  plan: (ctx: DirectorPlanContext) => Promise<DirectorPlan>;
  /** Never create more than this many issues in a single run. */
  maxNewIssuesPerRun: number;
  /** Explicit MVP epic ref; falls back to the open issue labeled "epic". */
  epicRef?: string;
  /** Lookback window for "shipped" in the digest. Default 24h. */
  digestWindowMs?: number;
  now: number;
  log: Logger;
}

export interface DirectorRunResult {
  createdRefs: string[];
  reprioritizedRefs: string[];
  digestPosted: boolean;
  skippedDuplicates: number;
}

export async function runDirectorOnce(opts: DirectorRunOptions): Promise<DirectorRunResult> {
  const { api, appKey, log } = opts;
  const digestWindowMs = opts.digestWindowMs ?? 24 * 60 * 60 * 1000;
  const result: DirectorRunResult = {
    createdRefs: [],
    reprioritizedRefs: [],
    digestPosted: false,
    skippedDuplicates: 0,
  };

  const [issues, recentRuns] = await Promise.all([
    api.listIssues(appKey, { limit: 200 }),
    api.listRuns({ limit: 100 }).catch((err) => {
      log.warn("director: failed to list runs", { error: String(err) });
      return [] as RunWithIssue[];
    }),
  ]);

  let plan: DirectorPlan;
  try {
    plan = await opts.plan({ appKey, issues, recentRuns });
  } catch (err) {
    log.warn("director: planning failed; still posting the digest", { error: String(err) });
    plan = { newIssues: [], reprioritizations: [] };
  }

  const deduped = dedupeNewIssues(
    issues.map((i) => i.title),
    plan.newIssues,
  );
  result.skippedDuplicates = plan.newIssues.length - deduped.length;
  const capped = capNewIssues(deduped, opts.maxNewIssuesPerRun);

  // Grows as issues are created, so a later draft in the same batch can depend on an earlier one.
  const knownIssues = [...issues];
  for (const draft of capped) {
    let created: Issue;
    try {
      created = await api.createIssue(appKey, toCreateIssueInput(draft));
    } catch (err) {
      log.warn("director: failed to create issue", { title: draft.title, error: String(err) });
      continue;
    }
    result.createdRefs.push(created.ref);
    knownIssues.push(created);
    for (const dep of draft.dependencies) {
      const blocker = resolveDependencyRef(knownIssues, dep);
      if (!blocker || blocker.ref === created.ref) continue;
      try {
        await api.addDependency(created.ref, blocker.ref);
      } catch (err) {
        log.warn("director: failed to add dependency", { ref: created.ref, dep, error: String(err) });
      }
    }
  }

  for (const { ref, priority } of plan.reprioritizations) {
    if (!issues.some((i) => i.ref === ref)) continue; // only re-prioritize issues that exist today
    try {
      await api.updateIssue(ref, { priority });
      result.reprioritizedRefs.push(ref);
    } catch (err) {
      log.warn("director: failed to reprioritize", { ref, error: String(err) });
    }
  }

  const epic = findEpicIssue(issues, opts.epicRef);
  if (!epic) {
    log.warn("director: no MVP epic found (label 'epic'); skipping the digest", { appKey });
  } else {
    try {
      const comments = await api.listComments(epic.ref);
      if (hasDigestForToday(comments, opts.now)) {
        log.info("director: digest already posted today; skipping", { epic: epic.ref });
      } else {
        const digest = computeDigest(issues, recentRuns, { now: opts.now, windowMs: digestWindowMs });
        await api.addComment(epic.ref, { body: buildDigestComment(digest, opts.now) });
        result.digestPosted = true;
      }
    } catch (err) {
      log.warn("director: failed to post digest", { epic: epic.ref, error: String(err) });
    }
  }

  log.info("director run complete", {
    appKey,
    created: result.createdRefs,
    skippedDuplicates: result.skippedDuplicates,
    reprioritized: result.reprioritizedRefs,
    digestPosted: result.digestPosted,
    usage: plan.usage,
  });
  return result;
}

/** Periodic tick; never throws (a broken run must not take the runner down). */
export async function runDirectorLoop(opts: {
  intervalMs: number;
  signal: AbortSignal;
  log: Logger;
  run: () => Promise<DirectorRunResult>;
}): Promise<void> {
  let lastError: string | null = null;
  while (!opts.signal.aborted) {
    try {
      await opts.run();
      if (lastError) opts.log.info("director recovered");
      lastError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== lastError) opts.log.warn("director run failed", { error: msg });
      lastError = msg;
    }
    await sleep(opts.intervalMs, opts.signal);
  }
}
