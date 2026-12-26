import { describe, expect, it } from "vitest";
import { countOpenAgentPrs } from "./preview-clients";
import {
  type ClosedPr,
  type GitHubClient,
  type OpenPr,
  openAgentPrGate,
  PREVIEW_STATUS_CONTEXT,
  type PreviewDeployment,
  runPreviewSweepLoop,
  sweepPreviews,
  triggerPreviewSweep,
  type VercelClient,
} from "./preview-sweep";
import type { Logger } from "./types";

const NOW = 1_766_000_000_000;
const HOUR = 60 * 60 * 1000;

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const deployment = (over: Partial<PreviewDeployment>): PreviewDeployment => ({
  id: "dpl_x",
  url: "project-abc.vercel.app",
  state: "READY",
  target: "preview",
  branch: "agent/pm-1-aaaa",
  sha: "sha-1",
  createdAt: NOW - 2 * HOUR,
  ...over,
});

function fakeVercel(deployments: PreviewDeployment[]): VercelClient & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    listDeployments: async () => deployments,
    deleteDeployment: async (d) => {
      deleted.push(d.id);
    },
  };
}

interface SetStatus {
  sha: string;
  state: string;
  context: string;
  description: string;
  targetUrl?: string;
}

function fakeGithub(
  prs: OpenPr[],
  existingStatuses: Record<string, string> = {},
  opts: { closedPrs?: ClosedPr[]; deletedBranches?: string[] } = {},
): GitHubClient & { statuses: SetStatus[] } {
  const statuses: SetStatus[] = [];
  const deletedBranches = new Set(opts.deletedBranches ?? []);
  return {
    statuses,
    // Fixtures are same-repo PRs unless a test says otherwise (PM-65).
    listOpenPrs: async () => prs.map((p) => ({ sameRepo: true, ...p })),
    listClosedPrs: async () => (opts.closedPrs ?? []).map((p) => ({ sameRepo: true, ...p })),
    // Default: every branch still exists (fixtures don't model deleted branches unless asked).
    branchExists: async (branch) => !deletedBranches.has(branch),
    getStatus: async (sha, context) =>
      context === PREVIEW_STATUS_CONTEXT ? (existingStatuses[sha] ?? null) : null,
    setCommitStatus: async (opts) => {
      statuses.push(opts);
    },
  };
}

describe("sweepPreviews", () => {
  it("deletes only previews whose branch has no open PR and that are older than the minimum age", async () => {
    const openPr: OpenPr = { number: 30, branch: "agent/pm-50-bbbb", headSha: "sha-open" };
    const stale = deployment({ id: "dpl_stale", branch: "agent/pm-40-merged" });
    const noBranch = deployment({ id: "dpl_nobranch", branch: null });
    const young = deployment({ id: "dpl_young", branch: "agent/pm-41-closed", createdAt: NOW - HOUR / 2 });
    const hasPr = deployment({ id: "dpl_open", branch: openPr.branch, sha: "sha-open" });
    const vercel = fakeVercel([stale, noBranch, young, hasPr]);
    const github = fakeGithub([openPr]);

    const result = await sweepPreviews({ vercel, github, log: quiet, now: NOW });

    expect(vercel.deleted.sort()).toEqual(["dpl_nobranch", "dpl_stale"]);
    expect(result.deleted.map((d) => d.id).sort()).toEqual(["dpl_nobranch", "dpl_stale"]);
  });

  it("deletes a preview whose PR is merged/closed even when it's younger than the min age (PM-68)", async () => {
    const young = deployment({
      id: "dpl_merged_young",
      branch: "agent/pm-40-merged",
      createdAt: NOW - 5 * 60_000,
    });
    const github = fakeGithub([], {}, { closedPrs: [{ branch: "agent/pm-40-merged", state: "MERGED" }] });

    const result = await sweepPreviews({ vercel: fakeVercel([young]), github, log: quiet, now: NOW });

    expect(result.deleted.map((d) => d.id)).toEqual(["dpl_merged_young"]);
  });

  it("deletes a preview whose branch no longer exists even when it's younger than the min age (PM-68)", async () => {
    const young = deployment({
      id: "dpl_gone_young",
      branch: "agent/pm-41-gone",
      createdAt: NOW - 5 * 60_000,
    });
    const github = fakeGithub([], {}, { deletedBranches: ["agent/pm-41-gone"] });

    const result = await sweepPreviews({ vercel: fakeVercel([young]), github, log: quiet, now: NOW });

    expect(result.deleted.map((d) => d.id)).toEqual(["dpl_gone_young"]);
  });

  it("keeps a preview whose branch has no PR yet while it's younger than the min age (PM-68)", async () => {
    const young = deployment({
      id: "dpl_fresh_push",
      branch: "agent/pm-70-fresh",
      createdAt: NOW - 5 * 60_000,
    });
    const github = fakeGithub([]);

    const result = await sweepPreviews({ vercel: fakeVercel([young]), github, log: quiet, now: NOW });

    expect(result.deleted).toEqual([]);
  });

  it("reports every ERROR preview with the branch-limit symptom, deleted or not", async () => {
    const limited = deployment({
      id: "dpl_limited",
      branch: "agent/pm-71-limited",
      state: "ERROR",
      errorMessage: "Resource provisioning failed",
      createdAt: NOW - 5 * 60_000, // young, and no PR yet — not deleted, but still reported
    });
    const otherError = deployment({
      id: "dpl_other_error",
      branch: "agent/pm-72-other",
      state: "ERROR",
      errorMessage: "Build failed",
      createdAt: NOW - 5 * 60_000,
    });
    const github = fakeGithub([]);

    const result = await sweepPreviews({
      vercel: fakeVercel([limited, otherError]),
      github,
      log: quiet,
      now: NOW,
    });

    expect(result.deleted).toEqual([]);
    expect(result.provisioningFailures).toEqual([
      {
        branch: "agent/pm-71-limited",
        message: expect.stringContaining("Resource provisioning failed"),
      },
    ]);
  });

  it("never deletes production deployments or deployments with an unknown target", async () => {
    const production = deployment({
      id: "dpl_prod",
      target: "production",
      branch: "main",
      createdAt: NOW - 100 * HOUR,
    });
    const unknown = deployment({ id: "dpl_unknown", target: null, branch: "agent/pm-9-gone" });
    const vercel = fakeVercel([production, unknown]);

    const result = await sweepPreviews({ vercel, github: fakeGithub([]), log: quiet, now: NOW });

    expect(vercel.deleted).toEqual([]);
    expect(result.deleted).toEqual([]);
  });

  it("logs what it deleted", async () => {
    const logged: { msg: string; data?: Record<string, unknown> }[] = [];
    const log: Logger = { ...quiet, info: (msg, data) => logged.push({ msg, data }) };
    const vercel = fakeVercel([deployment({ id: "dpl_gone", url: "gone.vercel.app" })]);

    await sweepPreviews({ vercel, github: fakeGithub([]), log, now: NOW });

    const line = logged.find((l) => l.msg === "deleted stale preview deployment");
    expect(line?.data).toMatchObject({ url: "gone.vercel.app", branch: "agent/pm-1-aaaa" });
  });

  it("posts a failing 'Preview critical tests' status when the PR head's latest preview errored", async () => {
    const pr: OpenPr = { number: 26, branch: "agent/pm-45-cccc", headSha: "sha-err" };
    const errored = deployment({
      id: "dpl_err",
      branch: pr.branch,
      sha: pr.headSha,
      state: "ERROR",
      createdAt: NOW - 10 * 60_000,
      errorMessage: "Resource provisioning failed",
      inspectorUrl: "https://vercel.com/acme/project/dpl_err",
    });
    const github = fakeGithub([pr]);

    const result = await sweepPreviews({ vercel: fakeVercel([errored]), github, log: quiet, now: NOW });

    expect(github.statuses).toEqual([
      {
        sha: "sha-err",
        state: "failure",
        context: "Preview critical tests",
        description: "Preview deployment errored: Resource provisioning failed",
        targetUrl: "https://vercel.com/acme/project/dpl_err",
      },
    ]);
    expect(result.statuses).toEqual([
      { prNumber: 26, sha: "sha-err", description: expect.stringContaining("provisioning failed") },
    ]);
    // the errored preview still has an open PR, so it is not deleted
    expect(result.deleted).toEqual([]);
  });

  it("does not post when a newer deployment for the head succeeded or the status is already settled", async () => {
    const prRetried: OpenPr = { number: 27, branch: "b-retried", headSha: "sha-retried" };
    const prReported: OpenPr = { number: 28, branch: "b-reported", headSha: "sha-reported" };
    const github = fakeGithub([prRetried, prReported], { "sha-reported": "failure" });
    const vercel = fakeVercel([
      deployment({
        id: "d1",
        branch: "b-retried",
        sha: "sha-retried",
        state: "ERROR",
        createdAt: NOW - HOUR,
      }),
      deployment({
        id: "d2",
        branch: "b-retried",
        sha: "sha-retried",
        state: "READY",
        createdAt: NOW - 1000,
      }),
      deployment({
        id: "d3",
        branch: "b-reported",
        sha: "sha-reported",
        state: "ERROR",
        createdAt: NOW - 1000,
      }),
    ]);

    const result = await sweepPreviews({ vercel, github, log: quiet, now: NOW });

    expect(github.statuses).toEqual([]);
    expect(result.statuses).toEqual([]);
  });
});

describe("triggerPreviewSweep (PM-68)", () => {
  it("runs the sweep immediately, after a merge, outside the regular interval", async () => {
    let calls = 0;
    const sweep = async () => {
      calls++;
      return { deleted: [], statuses: [], provisioningFailures: [] };
    };

    await triggerPreviewSweep({ sweep, log: quiet });

    expect(calls).toBe(1);
  });

  it("never throws, even when the sweep itself fails", async () => {
    const warnings: { msg: string; data?: Record<string, unknown> }[] = [];
    const log: Logger = { ...quiet, warn: (msg, data) => warnings.push({ msg, data }) };
    const sweep = async () => {
      throw new Error("vercel is down");
    };

    await expect(triggerPreviewSweep({ sweep, log })).resolves.toBeUndefined();
    expect(warnings).toMatchObject([{ msg: "post-merge preview sweep failed" }]);
  });
});

describe("runPreviewSweepLoop", () => {
  it("logs a persistent failure once, not on every sweep (PM-50)", async () => {
    const warnings: { msg: string; data?: Record<string, unknown> }[] = [];
    const log: Logger = { ...quiet, warn: (msg, data) => warnings.push({ msg, data }) };
    const controller = new AbortController();
    let sweeps = 0;
    const sweep = async () => {
      sweeps++;
      if (sweeps >= 4) controller.abort();
      throw new Error("vercel GET /v6/deployments → 403: still invalid after refresh");
    };

    await runPreviewSweepLoop({ intervalMs: 0, signal: controller.signal, log, sweep });

    expect(sweeps).toBe(4);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ msg: "preview sweep failed" });
  });

  it("logs again once the failure reason changes, and logs recovery once it clears", async () => {
    const events: { msg: string; data?: Record<string, unknown> }[] = [];
    const log: Logger = {
      ...quiet,
      warn: (msg, data) => events.push({ msg, data }),
      info: (msg, data) => events.push({ msg, data }),
    };
    const controller = new AbortController();
    let sweeps = 0;
    const sweep = async () => {
      sweeps++;
      if (sweeps === 1) throw new Error("auth failure A");
      if (sweeps === 2) throw new Error("auth failure A");
      if (sweeps === 3) throw new Error("auth failure B");
      if (sweeps === 4) return { deleted: [], statuses: [], provisioningFailures: [] };
      controller.abort();
      return { deleted: [], statuses: [], provisioningFailures: [] };
    };

    await runPreviewSweepLoop({ intervalMs: 0, signal: controller.signal, log, sweep });

    expect(events.filter((e) => e.msg === "preview sweep failed")).toHaveLength(2);
    expect(events.filter((e) => e.msg === "preview sweep recovered")).toHaveLength(1);
  });
});

describe("openAgentPrGate", () => {
  it("blocks at or above the cap, allows below, and fails open on errors", async () => {
    let n = 4;
    const gate = openAgentPrGate({ max: 4, count: async () => n, log: quiet });
    expect(await gate()).toContain("4 open agent PRs ≥ cap 4");
    n = 3;
    expect(await gate()).toBeNull();

    const broken = openAgentPrGate({
      max: 4,
      count: async () => {
        throw new Error("gh exploded");
      },
      log: quiet,
    });
    expect(await broken()).toBeNull();
  });
});

describe("fork PRs are untrusted (PM-65)", () => {
  it("a fork PR with a matching branch name doesn't keep a stale preview alive or get a status", async () => {
    const fork: OpenPr = { number: 99, branch: "agent/pm-40-merged", headSha: "sha-fork", sameRepo: false };
    const stale = deployment({ id: "dpl_stale", branch: "agent/pm-40-merged" });
    const errored = deployment({
      id: "dpl_err",
      branch: "agent/pm-40-merged",
      state: "ERROR",
      sha: "sha-fork",
    });
    const vercel = fakeVercel([stale, errored]);
    const github = fakeGithub([fork]);
    const r = await sweepPreviews({ vercel, github, log: quiet, now: NOW });
    expect(r.deleted.map((d) => d.id)).toContain("dpl_stale");
    expect(github.statuses).toEqual([]);
  });

  it("unknown provenance is treated as a fork (fails closed)", async () => {
    const unknown = { number: 98, branch: "agent/pm-40-merged", headSha: "sha-u", sameRepo: undefined };
    const stale = deployment({ id: "dpl_stale", branch: "agent/pm-40-merged" });
    const github: GitHubClient = { ...fakeGithub([]), listOpenPrs: async () => [unknown] };
    const r = await sweepPreviews({ vercel: fakeVercel([stale]), github, log: quiet, now: NOW });
    expect(r.deleted.map((d) => d.id)).toEqual(["dpl_stale"]);
  });
});

describe("countOpenAgentPrs (PM-65)", () => {
  const gh = (prs: OpenPr[]): GitHubClient => ({ ...fakeGithub([]), listOpenPrs: async () => prs });
  const me = async () => "owner";

  it("counts only same-repo agent/* PRs opened by the runner's own login", async () => {
    const count = countOpenAgentPrs(
      gh([
        { number: 1, branch: "agent/pm-1-aaaa", headSha: "a", sameRepo: true, author: "owner" },
        { number: 2, branch: "agent/pm-2-bbbb", headSha: "b", sameRepo: false, author: "stranger" },
        { number: 3, branch: "agent/pm-3-cccc", headSha: "c", sameRepo: true, author: "someone-else" },
        { number: 4, branch: "feat/x", headSha: "d", sameRepo: true, author: "owner" },
        { number: 5, branch: "agent/pm-5-eeee", headSha: "e", author: "owner" },
      ]),
      me,
    );
    expect(await count()).toBe(1);
  });
});
