import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Issue, RunUsage, RunWithIssue } from "@pm/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getReviewVerdict,
  issueRefFromBranch,
  type KeeperDeps,
  type KeeperGitHubClient,
  type KeeperPr,
  keepPrsOnce,
  MAX_CONFLICT_ATTEMPTS,
  NEEDS_OWNER_LABEL,
  runPrKeeperLoop,
} from "./pr-keeper";
import type { RunnerApi } from "./types";
import { run } from "./workspace/exec";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ok = { cmd: "node", args: ["-e", "process.exit(0)"] };

async function git(args: string[], cwd: string) {
  return run("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd);
}

function pr(over: Partial<KeeperPr> = {}): KeeperPr {
  return {
    number: 1,
    url: "https://github.com/o/r/pull/1",
    branch: "agent/pm-1-aaaaaaaa",
    headSha: "deadbeef",
    baseBranch: "main",
    mergeable: "UNKNOWN",
    mergeStateStatus: "UNKNOWN",
    reviewDecision: null,
    checksState: "none",
    labels: [],
    comments: [],
    ...over,
  };
}

function fakeGithub(prs: KeeperPr[]): KeeperGitHubClient & {
  updateBranchCalls: number[];
  mergeCalls: { number: number; headSha: string }[];
  commentCalls: { number: number; body: string }[];
} {
  const updateBranchCalls: number[] = [];
  const mergeCalls: { number: number; headSha: string }[] = [];
  const commentCalls: { number: number; body: string }[] = [];
  return {
    updateBranchCalls,
    mergeCalls,
    commentCalls,
    listOpenAgentPrs: async () => prs,
    updateBranch: async (p) => {
      updateBranchCalls.push(p.number);
    },
    mergeSquash: async (p) => {
      mergeCalls.push({ number: p.number, headSha: p.headSha });
    },
    comment: async (p, body) => {
      commentCalls.push({ number: p.number, body });
    },
  };
}

function fakeApi(
  issue: Partial<Issue> = {},
  runs: RunWithIssue[] = [],
): RunnerApi & {
  updateCalls: { ref: string; input: Record<string, unknown> }[];
  commentCalls: { ref: string; body: string }[];
  addUsageCalls: { runId: string; usage: RunUsage }[];
} {
  const updateCalls: { ref: string; input: Record<string, unknown> }[] = [];
  const commentCalls: { ref: string; body: string }[] = [];
  const addUsageCalls: { runId: string; usage: RunUsage }[] = [];
  let current: Issue = {
    id: "i1",
    ref: "PM-1",
    appId: "a1",
    appKey: "PM",
    number: 1,
    title: "Thing",
    description: null,
    acceptanceCriteria: null,
    state: "in_review",
    priority: 2,
    riskLevel: "low",
    labels: [],
    parentId: null,
    assignee: null,
    attemptCount: 0,
    infraCancelCount: 0,
    createdBy: "agent:worker",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...issue,
  };
  return {
    updateCalls,
    commentCalls,
    addUsageCalls,
    getIssue: async () => current,
    updateIssue: async (ref: string, input: Partial<Issue>) => {
      updateCalls.push({ ref, input: input as Record<string, unknown> });
      current = { ...current, ...input };
      return current;
    },
    addComment: async (ref: string, input: { body: string }) => {
      commentCalls.push({ ref, body: input.body });
      return { id: "c1", issueId: current.id, author: "runner:t", body: input.body, createdAt: "now" };
    },
    listRuns: async () => runs,
    addRunUsage: async (runId: string, usage: RunUsage) => {
      addUsageCalls.push({ runId, usage });
      return {} as never;
    },
  } as unknown as RunnerApi & {
    updateCalls: { ref: string; input: Record<string, unknown> }[];
    commentCalls: { ref: string; body: string }[];
    addUsageCalls: { runId: string; usage: RunUsage }[];
  };
}

describe("issueRefFromBranch", () => {
  it("extracts the issue ref from a branch created by workspace/pipeline.ts's branchName", () => {
    expect(issueRefFromBranch("agent/pm-62-279ab172")).toBe("PM-62");
    expect(issueRefFromBranch("agent/sdk-1-00000000")).toBe("SDK-1");
    expect(issueRefFromBranch("not-agent/pm-1-aaaaaaaa")).toBeNull();
    expect(issueRefFromBranch("agent/something-else")).toBeNull();
  });
});

describe("getReviewVerdict", () => {
  it("reuses the PM-26 verdict marker, taking the latest comment", () => {
    expect(getReviewVerdict([{ body: "**Reviewer verdict: APPROVED ✅** — PM-1" }])).toBe("approve");
    expect(getReviewVerdict([{ body: "**Reviewer verdict: CHANGES REQUESTED ❌**" }])).toBe(
      "request_changes",
    );
    expect(getReviewVerdict([{ body: "unrelated" }])).toBeNull();
    expect(
      getReviewVerdict([
        { body: "**Reviewer verdict: CHANGES REQUESTED ❌**" },
        { body: "**Reviewer verdict: APPROVED ✅**" },
      ]),
    ).toBe("approve");
  });
});

describe("keepPrsOnce: BEHIND", () => {
  it("calls update-branch once and takes no other action", async () => {
    const github = fakeGithub([pr({ mergeStateStatus: "BEHIND", mergeable: "MERGEABLE" })]);
    const api = fakeApi();
    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo: "/unused",
      workRoot: "/unused",
      attempts: new Map(),
      resolveConflicts: async () => ({ ok: true }),
    });
    expect(github.updateBranchCalls).toEqual([1]);
    expect(github.mergeCalls).toEqual([]);
    expect(api.updateCalls).toEqual([]);
  });
});

describe("keepPrsOnce: auto-merge gate (PM-25 reuse)", () => {
  let root: string;
  let origin: string;
  let repo: string;
  let branch: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pm-prkeeper-merge-"));
    origin = join(root, "origin.git");
    repo = join(root, "repo");
    await run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
    await run("git", ["clone", "-q", origin, repo], root);
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "init"], repo);
    await git(["push", "-q", "origin", "HEAD:main"], repo);

    branch = "agent/pm-1-aaaaaaaa";
    await git(["switch", "-c", branch], repo);
    await writeFile(join(repo, "src-feature.ts"), "export const x = 1;\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "feature"], repo);
    await git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], repo);
    await git(["switch", "main"], repo);
  });

  const approvedPr = (headSha: string) =>
    pr({
      branch,
      headSha,
      baseBranch: "main",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      checksState: "success",
      comments: [{ body: "**Reviewer verdict: APPROVED ✅** — PM-1" }],
    });

  it("squash-merges with --match-head-commit and marks the issue done when green + approved + low-risk", async () => {
    const headSha = (await run("git", ["rev-parse", `refs/heads/${branch}`], repo)).trim();
    const github = fakeGithub([approvedPr(headSha)]);
    const api = fakeApi({ ref: "PM-1", riskLevel: "low" });
    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot: join(root, "work"),
      attempts: new Map(),
      resolveConflicts: async () => ({ ok: true }),
    });
    expect(github.mergeCalls).toEqual([{ number: 1, headSha }]);
    expect(api.updateCalls).toEqual([{ ref: "PM-1", input: { state: "done" } }]);
  });

  it("runs onMerged right after the squash-merge (PM-68)", async () => {
    const headSha = (await run("git", ["rev-parse", `refs/heads/${branch}`], repo)).trim();
    const github = fakeGithub([approvedPr(headSha)]);
    const api = fakeApi({ ref: "PM-1", riskLevel: "low" });
    let onMergedCalls = 0;
    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot: join(root, "work"),
      attempts: new Map(),
      resolveConflicts: async () => ({ ok: true }),
      onMerged: async () => {
        onMergedCalls++;
      },
    });
    expect(github.mergeCalls).toEqual([{ number: 1, headSha }]);
    expect(onMergedCalls).toBe(1);
  });

  it("a failing onMerged doesn't undo the merge or block the issue moving to done (PM-68)", async () => {
    const headSha = (await run("git", ["rev-parse", `refs/heads/${branch}`], repo)).trim();
    const github = fakeGithub([approvedPr(headSha)]);
    const api = fakeApi({ ref: "PM-1", riskLevel: "low" });
    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot: join(root, "work"),
      attempts: new Map(),
      resolveConflicts: async () => ({ ok: true }),
      onMerged: async () => {
        throw new Error("vercel is down");
      },
    });
    expect(github.mergeCalls).toEqual([{ number: 1, headSha }]);
    expect(api.updateCalls).toEqual([{ ref: "PM-1", input: { state: "done" } }]);
  });

  it.each(["medium", "high"] as const)("never merges a %s-risk PR", async (riskLevel) => {
    const headSha = (await run("git", ["rev-parse", `refs/heads/${branch}`], repo)).trim();
    const github = fakeGithub([approvedPr(headSha)]);
    const api = fakeApi({ ref: "PM-1", riskLevel });
    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot: join(root, "work"),
      attempts: new Map(),
      resolveConflicts: async () => ({ ok: true }),
    });
    expect(github.mergeCalls).toEqual([]);
    expect(api.updateCalls).toEqual([]);
  });

  it("does not merge when checks aren't green or there is no reviewer approval", async () => {
    const headSha = (await run("git", ["rev-parse", `refs/heads/${branch}`], repo)).trim();
    const notGreen = approvedPr(headSha);
    notGreen.checksState = "pending";
    const notApproved = { ...approvedPr(headSha), comments: [] };
    const github = fakeGithub([notGreen, notApproved]);
    const api = fakeApi({ ref: "PM-1", riskLevel: "low" });
    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot: join(root, "work"),
      attempts: new Map(),
      resolveConflicts: async () => ({ ok: true }),
    });
    expect(github.mergeCalls).toEqual([]);
  });
});

describe("keepPrsOnce: conflict resolution", () => {
  let root: string;
  let origin: string;
  let repo: string;
  let branch: string;
  let headSha: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pm-prkeeper-conflict-"));
    origin = join(root, "origin.git");
    repo = join(root, "repo");
    const scratch = join(root, "scratch");
    await run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
    await run("git", ["clone", "-q", origin, repo], root);
    await writeFile(join(repo, "shared.txt"), "base\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "init"], repo);
    await git(["push", "-q", "origin", "HEAD:main"], repo);

    // The PR branch and a conflicting main commit are built from a throwaway clone, so `repo`
    // (the keeper's own checkout, matching config.repos[appKey] in production) stays on main.
    await run("git", ["clone", "-q", origin, scratch], root);
    branch = "agent/pm-1-aaaaaaaa";
    await git(["switch", "-c", branch], scratch);
    await writeFile(join(scratch, "shared.txt"), "base\nfeature line\n");
    await git(["add", "-A"], scratch);
    await git(["commit", "-q", "-m", "feature"], scratch);
    headSha = (await run("git", ["rev-parse", "HEAD"], scratch)).trim();
    await git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], scratch);

    await git(["switch", "main"], scratch);
    await writeFile(join(scratch, "shared.txt"), "base\nmain line\n");
    await git(["add", "-A"], scratch);
    await git(["commit", "-q", "-m", "main change"], scratch);
    await git(["push", "-q", "origin", "HEAD:main"], scratch);
  });

  const conflictingPr = () =>
    pr({ branch, headSha, baseBranch: "main", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });

  it("resolves a trivially resolvable conflict, runs validation, and pushes a merge commit (never forced)", async () => {
    const github = fakeGithub([conflictingPr()]);
    const api = fakeApi({ ref: "PM-1", labels: [] });
    const pushCalls: string[][] = [];
    const workRoot = join(root, "work");

    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot,
      attempts: new Map(),
      validate: [ok],
      resolveConflicts: async ({ dir, conflictFiles }) => {
        expect(conflictFiles).toEqual(["shared.txt"]);
        await writeFile(join(dir, "shared.txt"), "base\nresolved line\n");
        return { ok: true };
      },
      push: async (opts) => {
        const args = ["push", opts.remote, opts.branch];
        pushCalls.push(args);
        await run("git", args, opts.dir, opts.signal);
      },
    });

    expect(github.commentCalls).toEqual([]);
    expect(api.updateCalls).toEqual([]);
    expect(pushCalls).toEqual([["push", "origin", branch]]);
    for (const args of pushCalls) expect(args).not.toContain("--force");

    // Verify a real merge commit landed on origin's branch with two parents and resolved content.
    const verify = join(root, "verify");
    await run("git", ["clone", "-q", "-b", branch, origin, verify], root);
    const content = await readFile(join(verify, "shared.txt"), "utf8");
    expect(content).toBe("base\nresolved line\n");
    const parents = (await run("git", ["log", "-1", "--format=%P"], verify)).trim().split(/\s+/);
    expect(parents).toHaveLength(2);
  });

  it("records conflict-resolution usage onto the run that opened the PR (PM-66)", async () => {
    const github = fakeGithub([conflictingPr()]);
    const openingRun = {
      id: "run-1",
      branch,
      issueRef: "PM-1",
      issueTitle: "Thing",
    } as unknown as RunWithIssue;
    const api = fakeApi({ ref: "PM-1", labels: [] }, [openingRun]);
    const workRoot = join(root, "work");

    await keepPrsOnce({
      github,
      api,
      log: quiet,
      repo,
      workRoot,
      attempts: new Map(),
      validate: [ok],
      resolveConflicts: async ({ dir }) => {
        await writeFile(join(dir, "shared.txt"), "base\nresolved line\n");
        return { ok: true, usage: { "claude-test": { inputTokens: 11, outputTokens: 4 } } };
      },
      push: async () => {},
    });

    expect(api.addUsageCalls).toEqual([
      { runId: "run-1", usage: { "claude-test": { inputTokens: 11, outputTokens: 4 } } },
    ]);
  });

  it("gives up after 2 attempts, comments the conflicting files, labels the issue needs-owner, and stops retrying", async () => {
    const github = fakeGithub([conflictingPr()]);
    const api = fakeApi({ ref: "PM-1", labels: [] });
    const workRoot = join(root, "work");
    let resolveCalls = 0;
    const deps: KeeperDeps = {
      github,
      api,
      log: quiet,
      repo,
      workRoot,
      attempts: new Map(),
      validate: [ok],
      // Never actually removes the conflict markers, so resolution keeps failing.
      resolveConflicts: async () => {
        resolveCalls++;
        return { ok: true };
      },
    };

    await keepPrsOnce(deps);
    expect(deps.attempts.get(`1:${headSha}`)).toBe(1);
    expect(github.commentCalls).toEqual([]);

    await keepPrsOnce(deps);
    expect(deps.attempts.get(`1:${headSha}`)).toBe(MAX_CONFLICT_ATTEMPTS);
    expect(github.commentCalls).toHaveLength(1);
    expect(github.commentCalls[0]?.body).toContain("shared.txt");
    expect(api.updateCalls).toEqual([{ ref: "PM-1", input: { labels: [NEEDS_OWNER_LABEL] } }]);

    // A third tick must not retry the same head.
    await keepPrsOnce(deps);
    expect(resolveCalls).toBe(MAX_CONFLICT_ATTEMPTS);
    expect(github.commentCalls).toHaveLength(1);
  });
});

describe("runPrKeeperLoop", () => {
  it("never ticks while a coding run is in flight", async () => {
    const controller = new AbortController();
    let checks = 0;
    const isCodingRunActive = () => {
      checks++;
      if (checks >= 3) controller.abort();
      return true;
    };
    let ticks = 0;
    await runPrKeeperLoop({
      intervalMs: 0,
      signal: controller.signal,
      log: quiet,
      isCodingRunActive,
      tick: async () => {
        ticks++;
      },
    });
    expect(ticks).toBe(0);
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  it("ticks when no coding run is active, and logs a failure once (not every tick)", async () => {
    const controller = new AbortController();
    const warnings: { msg: string }[] = [];
    let ticks = 0;
    await runPrKeeperLoop({
      intervalMs: 0,
      signal: controller.signal,
      log: { ...quiet, warn: (msg) => warnings.push({ msg }) },
      isCodingRunActive: () => false,
      tick: async () => {
        ticks++;
        if (ticks >= 3) controller.abort();
        throw new Error("gh exploded");
      },
    });
    expect(ticks).toBe(3);
    expect(warnings).toHaveLength(1);
  });
});
