import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Issue, Run } from "@pm/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import type { RunnerConfig } from "../config";
import type { RunContext } from "../types";
import { exec, run, sanitizedEnv } from "./exec";
import {
  type AgentStepResult,
  branchName,
  mergeUsage,
  type PipelineDeps,
  type ReviewResult,
  removeTurboCaches,
  runPipeline,
} from "./pipeline";
import { type ChangedFile, parseNameStatus, protectedViolations } from "./protected";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ok = { cmd: "node", args: ["-e", "process.exit(0)"] };
const bad = { cmd: "node", args: ["-e", "console.log('boom'); process.exit(3)"] };

let origin: string;
let clone: string;
let workRoot: string;

async function git(args: string[], cwd: string) {
  return run("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd);
}

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "pm-pipeline-"));
  origin = join(root, "origin.git");
  clone = join(root, "clone");
  workRoot = join(root, "work");
  await run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
  await run("git", ["clone", "-q", origin, clone], root);
  await writeFile(join(clone, "README.md"), "hello\n");
  await git(["add", "-A"], clone);
  await git(["commit", "-q", "-m", "init"], clone);
  await git(["push", "-q", "origin", "HEAD:main"], clone);
});

type Emitted = { type: string; message: string; data?: Record<string, unknown> };

function ctx(
  labels: string[] = [],
  runId = "abcdef1234567890",
): RunContext & { events: Emitted[]; comments: string[] } {
  const events: Emitted[] = [];
  const comments: string[] = [];
  const config = { name: "t", repos: { T1: clone }, workRoot } as unknown as RunnerConfig;
  return {
    events,
    comments,
    run: { id: runId, attempt: 2 } as unknown as Run,
    issue: {
      ref: "T1-7",
      appKey: "T1",
      title: "Do thing",
      labels,
      riskLevel: "low",
      acceptanceCriteria: "- works",
    } as unknown as Issue,
    config,
    api: {
      addComment: async (_ref: string, input: { body: string }) => comments.push(input.body),
    } as never,
    signal: new AbortController().signal,
    emit: (e) => events.push(e),
    setBranch: () => {},
    log: quiet,
  };
}

const writes =
  (files: Record<string, string>, result: Partial<AgentStepResult> = {}) =>
  async (_c: RunContext, dir: string): Promise<AgentStepResult> => {
    for (const [p, content] of Object.entries(files)) {
      await exec("mkdir", ["-p", join(dir, p, "..")], { cwd: dir });
      await writeFile(join(dir, p), content);
    }
    return { ok: true, summary: "made changes", ...result };
  };

function deps(over: Partial<PipelineDeps> = {}): PipelineDeps & { prs: unknown[] } {
  const prs: unknown[] = [];
  return {
    prs,
    agent: writes({ "src/feature.ts": "export const x = 1;\n" }),
    validate: [ok],
    openPr: async (o) => {
      prs.push(o);
      return "https://github.com/o/r/pull/42";
    },
    ...over,
  };
}

describe("protected paths", () => {
  it("parses name-status and flags protected files", () => {
    const files = parseNameStatus(
      "M\tsrc/a.ts\nA\ttests/critical/new.spec.ts\nM\t.github/workflows/ci.yml\nA\tpackages/db/migrations/0002_x.sql\nM\tpackages/db/migrations/meta/_journal.json\nM\tpackages/db/migrations/0000_init.sql\nR100\told.ts\tnew.ts",
    );
    expect(files.at(-1)).toEqual({ status: "R", path: "new.ts", oldPath: "old.ts" });
    expect(protectedViolations(files, [])).toEqual([
      ".github/workflows/ci.yml",
      "packages/db/migrations/0000_init.sql (existing migrations must not be modified)",
    ]);
    expect(protectedViolations(files, ["allow-protected"])).toEqual([]);
  });

  it("allows ADDING critical tests; modifying/deleting/renaming them needs the label (PM-44)", () => {
    expect(protectedViolations([{ status: "A", path: "tests/critical/x.spec.ts" }], [])).toEqual([]);
    const touched: ChangedFile[] = [
      { status: "M", path: "tests/critical/a.spec.ts" },
      { status: "D", path: "tests/critical/b.spec.ts" },
      { status: "R", path: "tests/e2e/c.spec.ts", oldPath: "tests/critical/c.spec.ts" },
      { status: "R", path: "tests/critical/d2.spec.ts", oldPath: "tests/critical/d.spec.ts" },
    ];
    expect(protectedViolations(touched, [])).toEqual([
      "tests/critical/a.spec.ts (existing critical tests must not be modified; only new files may be added)",
      "tests/critical/b.spec.ts (existing critical tests must not be deleted; only new files may be added)",
      "tests/critical/c.spec.ts (existing critical tests must not be renamed; only new files may be added)",
      "tests/critical/d.spec.ts (existing critical tests must not be renamed; only new files may be added)",
    ]);
    expect(protectedViolations(touched, ["allow-protected"])).toEqual([]);
  });
});

describe("sanitizedEnv", () => {
  it("strips tokens and secrets from child environments", () => {
    const env = sanitizedEnv({ CI: "true" }, {
      PATH: "/bin",
      PM_RUNNER_TOKEN: "x",
      PM_API_TOKEN: "x",
      AUTH_SECRET: "x",
      AWS_ACCESS_KEY_ID: "x",
      GITHUB_TOKEN: "x",
      TURBO_TOKEN: "x",
      TURBO_TEAM: "x",
      HOME: "/h",
    } as NodeJS.ProcessEnv);
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", CI: "true" });
  });
});

describe("removeTurboCaches", () => {
  it("removes every .turbo and node_modules/.cache/turbo without touching the rest", async () => {
    const root = await mkdtemp(join(tmpdir(), "pm-turbo-"));
    for (const p of [
      ".turbo/cache",
      "apps/web/.turbo",
      "node_modules/.cache/turbo",
      "node_modules/some-pkg/dist",
      ".git/objects",
      "src",
    ])
      await mkdir(join(root, p), { recursive: true });
    expect((await removeTurboCaches(root)).sort()).toEqual([
      ".turbo",
      "apps/web/.turbo",
      "node_modules/.cache/turbo",
    ]);
    expect(existsSync(join(root, ".turbo"))).toBe(false);
    expect(existsSync(join(root, "apps/web/.turbo"))).toBe(false);
    expect(existsSync(join(root, "node_modules/.cache/turbo"))).toBe(false);
    expect(existsSync(join(root, "node_modules/some-pkg/dist"))).toBe(true);
    expect(existsSync(join(root, ".git/objects"))).toBe(true);
    expect(await removeTurboCaches(root)).toEqual([]);
  });
});

describe("pipeline", () => {
  it("happy path: worktree → agent → commit → validate → push → PR → cleanup", async () => {
    const c = ctx();
    const d = deps();
    const result = await runPipeline(c, d);
    expect(result).toMatchObject({ status: "succeeded", prUrl: "https://github.com/o/r/pull/42" });
    const branch = branchName("T1-7", "abcdef1234567890");
    expect(result.branch).toBe(branch);
    // branch was pushed with the agent's commit
    const files = await run("git", ["ls-tree", "-r", "--name-only", branch], origin);
    expect(files.split("\n")).toContain("src/feature.ts");
    // PR body carries the issue + validation evidence
    expect(JSON.stringify(d.prs[0])).toContain("T1-7");
    // worktree cleaned up
    expect(existsSync(workRoot) ? await readdir(workRoot) : []).toEqual([]);
    expect(await run("git", ["worktree", "list"], clone)).not.toContain("t1-7");
  });

  it("never opens a PR when validation fails", async () => {
    const d = deps({ validate: [ok, bad] });
    const c = ctx();
    const result = await runPipeline(c, d);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("validation failed");
    expect(d.prs).toHaveLength(0);
    // nothing pushed
    expect(
      (await exec("git", ["rev-parse", "--verify", result.branch ?? "x"], { cwd: origin })).code,
    ).not.toBe(0);
    expect(c.events.some((e) => e.type === "validation" && e.message.includes("exit 3"))).toBe(true);
  });

  it("fails on protected paths unless the issue is labeled allow-protected", async () => {
    const agent = writes({ ".github/workflows/ci.yml": "# weakened\n" });
    const blocked = await runPipeline(ctx(), deps({ agent }));
    expect(blocked.status).toBe("failed");
    expect(blocked.error).toContain(".github/workflows/ci.yml");

    const allowed = await runPipeline(ctx(["allow-protected"]), deps({ agent }));
    expect(allowed.status).toBe("succeeded");
  });

  it("lets the agent ADD a new critical E2E test without the label (PM-44)", async () => {
    const agent = writes({ "tests/critical/new-flow.spec.ts": "// new E2E spec\n" });
    const r = await runPipeline(ctx(), deps({ agent }));
    expect(r.status).toBe("succeeded");
  });

  it("fails when the agent changes nothing or reports failure", async () => {
    expect((await runPipeline(ctx(), deps({ agent: async () => ({ ok: true, summary: "" }) }))).error).toBe(
      "agent made no changes",
    );
    const r = await runPipeline(
      ctx(),
      deps({ agent: async () => ({ ok: false, summary: "", error: "stuck" }) }),
    );
    expect(r).toMatchObject({ status: "failed", error: "stuck" });
  });

  it("cancels (instead of failing) when the agent step reports an infrastructure error (PM-46)", async () => {
    const infra = await runPipeline(
      ctx(),
      deps({
        agent: async () => ({
          ok: false,
          summary: "",
          error: "agent error: API Error: Connection closed mid-response",
        }),
      }),
    );
    expect(infra).toMatchObject({
      status: "cancelled",
      error: "agent error: API Error: Connection closed mid-response",
    });

    const stalled = await runPipeline(
      ctx(),
      deps({
        agent: async () => ({ ok: false, summary: "", error: "claude exited 143 without a result: " }),
      }),
    );
    expect(stalled.status).toBe("cancelled");

    // Reviewer rejections and validation failures are still genuine agent failures (unaffected).
    const r = await runPipeline(
      ctx(),
      deps({ agent: async () => ({ ok: false, summary: "", error: "validation failed: pnpm validate" }) }),
    );
    expect(r.status).toBe("failed");
  });

  it("runs validation with turbo cache reads forced off and remote-cache creds stripped", async () => {
    process.env.TURBO_TOKEN = "remote-cache-token";
    process.env.TURBO_TEAM = "my-team";
    try {
      // Fails unless TURBO_FORCE is set and the remote-cache credentials are gone.
      const probe = {
        cmd: "node",
        args: [
          "-e",
          "process.exit(process.env.TURBO_FORCE === 'true' && !process.env.TURBO_TOKEN && !process.env.TURBO_TEAM ? 0 : 7)",
        ],
      };
      expect((await runPipeline(ctx(), deps({ validate: [probe] }))).status).toBe("succeeded");
    } finally {
      delete process.env.TURBO_TOKEN;
      delete process.env.TURBO_TEAM;
    }
  });

  it("deletes agent-created turbo caches from the worktree before validation", async () => {
    const agent = writes({
      ".gitignore": "node_modules/\n.turbo/\n",
      "src/feature.ts": "export const x = 1;\n",
      ".turbo/cache/forged-hash.tar.zst": "forged",
      "apps/web/.turbo/turbo-build.log": "forged",
      "node_modules/.cache/turbo/forged-hash.tar.zst": "forged",
    });
    // Fails if any turbo cache directory survives into the validation step (cwd = worktree).
    const probe = {
      cmd: "node",
      args: [
        "-e",
        "const fs=require('fs');process.exit(['.turbo','apps/web/.turbo','node_modules/.cache/turbo'].some(p=>fs.existsSync(p))?8:0)",
      ],
    };
    const c = ctx();
    expect((await runPipeline(c, deps({ agent, validate: [probe] }))).status).toBe("succeeded");
    const cleared = c.events.find((e) => e.message === "cleared agent-created turbo caches");
    expect(((cleared?.data?.removed ?? []) as string[]).sort()).toEqual([
      ".turbo",
      "apps/web/.turbo",
      "node_modules/.cache/turbo",
    ]);
  });

  it("records the real duration of each validation command in run events", async () => {
    const slow = { cmd: "node", args: ["-e", "setTimeout(() => process.exit(0), 60)"] };
    const c = ctx();
    expect((await runPipeline(c, deps({ validate: [slow] }))).status).toBe("succeeded");
    const v = c.events.find((e) => e.type === "validation");
    expect(v?.data?.durationMs).toBeTypeOf("number");
    expect(v?.data?.durationMs as number).toBeGreaterThanOrEqual(50);
  });

  it("runs validation with bounded parallelism and heap (PM-31)", async () => {
    const probe = {
      cmd: "node",
      args: [
        "-e",
        "const e=process.env; process.exit(e.TURBO_CONCURRENCY==='2' && e.VITEST_MAX_WORKERS==='2' && /max-old-space-size/.test(e.NODE_OPTIONS||'') ? 0 : 7)",
      ],
    };
    expect((await runPipeline(ctx(), deps({ validate: [probe] }))).status).toBe("succeeded");
  });

  it("does not leak runner secrets into validation commands", async () => {
    process.env.PM_RUNNER_TOKEN = "super-secret";
    try {
      const probe = { cmd: "node", args: ["-e", "process.exit(process.env.PM_RUNNER_TOKEN ? 9 : 0)"] };
      expect((await runPipeline(ctx(), deps({ validate: [probe] }))).status).toBe("succeeded");
    } finally {
      delete process.env.PM_RUNNER_TOKEN;
    }
  });
});

describe("review gate (PM-26)", () => {
  const approve: ReviewResult = {
    verdict: "approve",
    criteria: [{ verdict: "pass", text: "works: proven by feature.test.ts" }],
    usage: { inputTokens: 7, outputTokens: 3 },
  };
  const requestChanges: ReviewResult = {
    verdict: "request_changes",
    criteria: [
      { verdict: "pass", text: "compiles: build ok" },
      { verdict: "fail", text: "works: no test proves it" },
    ],
    feedback: "Add feature.test.ts asserting the behaviour.",
  };

  function reviewDeps(review: PipelineDeps["review"], over: Partial<PipelineDeps> = {}) {
    const prComments: string[] = [];
    const merged: string[] = [];
    const d = deps({
      review,
      autoMerge: true,
      postPrComment: async (o) => {
        prComments.push(o.body);
      },
      // checks green + production smoke healthy unless a test overrides them
      waitForChecks: async () => null,
      smokeCheck: async () => null,
      mergePr: async (o) => {
        merged.push(o.prUrl);
      },
      ...over,
    });
    return { d, prComments, merged };
  }

  it("posts the per-criterion verdict as a PR comment and an issue comment, and auto-merges on approval", async () => {
    const c = ctx();
    const { d, prComments, merged } = reviewDeps(async () => approve);
    const result = await runPipeline(c, d);
    expect(result.status).toBe("succeeded");
    // same review body on the PR and the issue, with one verdict line per criterion
    expect(prComments).toHaveLength(1);
    expect(c.comments[0]).toEqual(prComments[0]);
    expect(prComments[0]).toContain("APPROVED");
    expect(prComments[0]).toContain("✅ works: proven by feature.test.ts");
    expect(prComments[0]).toContain("T1-7 (attempt 2)");
    expect(prComments[0]).toContain("https://github.com/o/r/pull/42");
    // approved + autoMerge + low-risk + green checks → merged, smoke ok → issue done (PM-25)
    expect(merged).toEqual(["https://github.com/o/r/pull/42"]);
    expect(result.nextIssueState).toBe("done");
    expect(c.comments[1]).toContain("Auto-merged ✅");
    // reviewer usage is folded into the run's usage
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
  });

  it("never auto-merges medium/high-risk issues, even when approved (stays in review + comment)", async () => {
    for (const riskLevel of ["medium", "high"]) {
      // distinct run id per iteration → distinct branch (the bare remote keeps earlier pushes)
      const c = ctx([], `${riskLevel}-run-0000000000`);
      (c.issue as { riskLevel: string }).riskLevel = riskLevel;
      const { d, prComments, merged } = reviewDeps(async () => approve);
      const result = await runPipeline(c, d);
      expect(result.status).toBe("succeeded");
      expect(result.nextIssueState).toBeUndefined(); // supervisor default: in_review
      expect(merged).toEqual([]);
      // the decision is explained on the PR and the issue
      const decision = prComments.find((b) => b.includes("Not auto-merged"));
      expect(decision).toContain("not low-risk");
      expect(decision).toContain(`the issue is marked ${riskLevel}-risk`);
      expect(c.comments).toContain(decision);
    }
  });

  it("never auto-merges risky paths or big diffs, explaining every reason", async () => {
    // new migration + schema change: allowed past the protected-path check, but never low-risk
    const agent = writes({
      "packages/db/migrations/0009_add_col.sql": "ALTER TABLE x ADD COLUMN y text;\n",
      "packages/db/src/schema.ts": "export const y = 1;\n",
    });
    const c = ctx([], "4444444444444444");
    const { d, prComments, merged } = reviewDeps(async () => approve, { agent });
    expect((await runPipeline(c, d)).nextIssueState).toBeUndefined();
    expect(merged).toEqual([]);
    expect(prComments[1]).toContain("touches database migrations (packages/db/migrations/0009_add_col.sql)");
    expect(prComments[1]).toContain("changes the database schema (packages/db/src/schema.ts)");

    // > 400 changed lines is never low-risk, even on harmless paths
    const big = ctx([], "5555555555555555");
    const bigDeps = reviewDeps(async () => approve, {
      agent: writes({ "src/generated.ts": `${"export const x = 1;\n".repeat(401)}` }),
    });
    expect((await runPipeline(big, bigDeps.d)).nextIssueState).toBeUndefined();
    expect(bigDeps.merged).toEqual([]);
    expect(bigDeps.prComments[1]).toContain("diff too large");
  });

  it("does not merge until checks are green; a red/erroring check watch stays in review", async () => {
    for (const [id, waitForChecks] of [
      ["6666666666666666", async () => "`gh pr checks` exit 1: lint failed"],
      [
        "7777777777777777",
        async () => {
          throw new Error("gh timed out");
        },
      ],
    ] as const) {
      const c = ctx([], id);
      const { d, prComments, merged } = reviewDeps(async () => approve, { waitForChecks });
      const result = await runPipeline(c, d);
      expect(result.status).toBe("succeeded");
      expect(result.nextIssueState).toBeUndefined();
      expect(merged).toEqual([]);
      expect(prComments[1]).toContain("required checks are not green");
      expect(c.comments[1]).toBe(prComments[1]);
    }
  });

  it("a failed merge stays in review with the error instead of done", async () => {
    const c = ctx([], "8888888888888888");
    const { d, prComments } = reviewDeps(async () => approve, {
      mergePr: async () => {
        throw new Error("merge conflict");
      },
    });
    const result = await runPipeline(c, d);
    expect(result.status).toBe("succeeded");
    expect(result.nextIssueState).toBeUndefined();
    expect(prComments[1]).toContain("squash-merge failed");
    expect(prComments[1]).toContain("merge conflict");
  });

  it("post-merge smoke failure opens an automatic revert PR and keeps the issue in review", async () => {
    const reverts: unknown[] = [];
    const c = ctx([], "9999999999999999");
    const { d, prComments, merged } = reviewDeps(async () => approve, {
      smokeCheck: async () => "GET /api/v1/health → 500",
      openRevertPr: async (o) => {
        reverts.push(o);
        return "https://github.com/o/r/pull/43";
      },
    });
    const result = await runPipeline(c, d);
    expect(result.status).toBe("succeeded");
    expect(merged).toHaveLength(1); // it DID merge — the smoke failure is post-merge
    expect(result.nextIssueState).toBeUndefined(); // but the issue is not done
    expect(reverts[0]).toMatchObject({ prUrl: "https://github.com/o/r/pull/42", base: "main" });
    expect(prComments[1]).toContain("production smoke");
    expect(prComments[1]).toContain("GET /api/v1/health → 500");
    expect(prComments[1]).toContain("https://github.com/o/r/pull/43"); // revert PR linked
    expect(c.comments[1]).toBe(prComments[1]);
  });

  it("if the revert PR cannot be opened, the comment demands a manual revert", async () => {
    const c = ctx([], "aaaaaaaaaaaaaaaa");
    const { d, prComments } = reviewDeps(async () => approve, {
      smokeCheck: async () => "health check failed",
      openRevertPr: async () => {
        throw new Error("gh is down");
      },
    });
    expect((await runPipeline(c, d)).nextIssueState).toBeUndefined();
    expect(prComments[1]).toContain("Could not open the revert PR");
    expect(prComments[1]).toContain("revert https://github.com/o/r/pull/42 manually");
  });

  it("request changes fails the run with the feedback and never merges", async () => {
    const c = ctx();
    const { d, prComments, merged } = reviewDeps(async () => requestChanges);
    const result = await runPipeline(c, d);
    // a failed run makes the API requeue the issue to todo and bump attemptCount
    expect(result.status).toBe("failed");
    expect(result.error).toContain("reviewer requested changes");
    expect(result.error).toContain("Add feature.test.ts");
    expect(result.prUrl).toBe("https://github.com/o/r/pull/42");
    expect(merged).toHaveLength(0);
    expect(prComments[0]).toContain("CHANGES REQUESTED");
    expect(prComments[0]).toContain("✅ compiles: build ok");
    expect(prComments[0]).toContain("❌ works: no test proves it");
    expect(prComments[0]).toContain("Add feature.test.ts asserting the behaviour.");
    expect(c.comments).toEqual(prComments);
  });

  it("auto-merge requires reviewer approval: no reviewer or a failed review never merges", async () => {
    // no reviewer configured → no merge even with autoMerge on
    const bare = reviewDeps(undefined);
    expect((await runPipeline(ctx([], "1111111111111111"), bare.d)).status).toBe("succeeded");
    expect(bare.merged).toHaveLength(0);

    // review errored → stays in review for a human, no merge, verdict posted
    const errored = reviewDeps(async () => ({
      verdict: "error" as const,
      criteria: [],
      error: "claude crashed",
    }));
    const c = ctx([], "2222222222222222");
    expect((await runPipeline(c, errored.d)).status).toBe("succeeded");
    expect(errored.merged).toHaveLength(0);
    expect(c.comments[0]).toContain("REVIEW FAILED");
    expect(c.comments[0]).toContain("claude crashed");

    // review step throwing is contained the same way
    const throwing = reviewDeps(async () => {
      throw new Error("boom");
    });
    expect((await runPipeline(ctx([], "3333333333333333"), throwing.d)).status).toBe("succeeded");
    expect(throwing.merged).toHaveLength(0);
  });

  it("comment-posting failures never block the verdict", async () => {
    const c = ctx();
    const { d, merged } = reviewDeps(async () => approve, {
      postPrComment: async () => {
        throw new Error("gh is down");
      },
    });
    const result = await runPipeline(c, d);
    expect(result.status).toBe("succeeded");
    expect(merged).toHaveLength(1); // approval still merges
    expect(c.events.some((e) => e.type === "error" && e.message.includes("gh is down"))).toBe(true);
  });
});

describe("mergeUsage", () => {
  it("sums token counts and cost across worker and reviewer", () => {
    expect(
      mergeUsage({ inputTokens: 100, costUsd: 0.4, model: "m" }, { inputTokens: 20, outputTokens: 5 }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 5,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
      costUsd: 0.4,
      durationMs: undefined,
      model: "m",
    });
    expect(mergeUsage(undefined, { inputTokens: 1 })).toEqual({ inputTokens: 1 });
    expect(mergeUsage(undefined, undefined)).toBeUndefined();
  });
});
