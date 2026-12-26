/**
 * End-to-end review flow (PM-26) against the real API (in-process, PGlite) and real git:
 * the reviewer's "request changes" sends the issue back to `todo` with feedback and a bumped
 * attempt count; a later approval of a low-risk change with green checks triggers the
 * auto-merge gate (PM-25): squash-merge, passing production smoke, and the issue lands on done.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "@pm/api";
import { apiTokens, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { PmClient } from "@pm/sdk";
import { describe, expect, it } from "vitest";
import type { RunnerConfig } from "./config";
import { runRunner } from "./runner";
import type { Executor, Logger } from "./types";
import { run } from "./workspace/exec";
import { type PipelineDeps, type ReviewResult, runPipeline } from "./workspace/pipeline";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

describe("review flow against the real API (in-process)", () => {
  it("request changes → todo + attempt++, feedback on the issue; approval → in_review + auto-merge", async () => {
    const { db, close } = await createTestDb();
    const server = createApi({ getDb: () => db });
    const mk = async (principal: string, scopes: string[]) => {
      const t = generateToken();
      await db
        .insert(apiTokens)
        .values({ name: principal, principal, tokenHash: t.hash, prefix: t.prefix, scopes });
      return new PmClient({
        baseUrl: "http://test.local",
        token: t.token,
        fetch: async (input, init) => server.request(input as string, init),
      });
    };
    const owner = await mk("user:owner", ["admin"]);
    const runnerClient = await mk("runner:test-runner", ["read", "write"]);
    await owner.createApp({ key: "TT", name: "TT" });
    const issue = await owner.createIssue("TT", {
      title: "Add feature",
      acceptanceCriteria: "- feature file exists",
      state: "todo",
    });

    // real git fixture for the pipeline
    const root = await mkdtemp(join(tmpdir(), "pm-review-flow-"));
    const origin = join(root, "origin.git");
    const clone = join(root, "clone");
    await run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
    await run("git", ["clone", "-q", origin, clone], root);
    await writeFile(join(clone, "README.md"), "hello\n");
    await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], clone);
    await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], clone);
    await run("git", ["push", "-q", "origin", "HEAD:main"], clone);

    const config: RunnerConfig = {
      apiUrl: "http://test.local",
      token: "unused",
      agentToken: "",
      name: "test-runner",
      hostname: "test",
      appKeys: ["TT"],
      agent: "agent:worker",
      repos: { TT: clone },
      workRoot: join(root, "work"),
      maxConcurrent: 1,
      minAvailableGb: 0,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 10_000,
      executor: "test",
      autoMerge: true,
      maxOpenPrs: 0,
      previewSweepIntervalMs: 0,
      prKeeperIntervalMs: 0,
      vercelProject: "",
      vercelTeam: "",
      selfUpdateIntervalMs: 0,
      version: "0",
      chatEnabled: false,
      ollamaUrl: "",
      chatPollActiveMs: 1500,
      chatPollIdleMs: 20_000,
      chatMcpToken: "",
      directorIntervalMs: 0,
      directorMaxNewIssuesPerRun: 3,
      directorEpicRef: "",
      cloudMode: false,
      idleShutdownMinutes: 30,
      ssmParams: { runnerToken: "", claudeOauth: "", agentToken: "", chatMcpToken: "", gitPushToken: "" },
      githubIdentity: "",
    };

    const merged: string[] = [];
    const prComments: string[] = [];
    let verdict: ReviewResult;
    const deps: PipelineDeps = {
      agent: async (_ctx, dir) => {
        await writeFile(join(dir, "feature.txt"), "done\n");
        return { ok: true, summary: "Added feature.txt, proven by test X", title: "feat: add feature" };
      },
      validate: [{ cmd: "node", args: ["-e", "process.exit(0)"] }],
      openPr: async () => "https://github.com/o/r/pull/7",
      review: async () => verdict,
      postPrComment: async (o) => {
        prComments.push(o.body);
      },
      waitForChecks: async () => null, // checks green
      smokeCheck: async () => null, // production healthy after merge
      mergePr: async (o) => {
        merged.push(o.prUrl);
      },
    };
    const executor: Executor = (ctx) => runPipeline(ctx, deps);
    // One iteration = one claim; runRunner waits for the in-flight run before returning.
    const loop = () =>
      runRunner({
        config,
        api: runnerClient,
        executor,
        log: quiet,
        signal: new AbortController().signal,
        maxIterations: 1,
      });

    // Attempt 1: the reviewer requests changes.
    verdict = {
      verdict: "request_changes",
      criteria: [{ verdict: "fail", text: "feature file exists: no test proves it" }],
      feedback: "Add a test that proves the feature file exists.",
    };
    expect((await loop()).finished).toEqual({ failed: 1 });

    let after = await owner.getIssue(issue.ref);
    expect(after.state).toBe("todo"); // sent back for another attempt
    expect(after.attemptCount).toBe(1); // attempt was consumed
    expect(after.assignee).toBeNull();
    const comments = await owner.listComments(issue.ref);
    const review = comments.find((c) => c.body.includes("CHANGES REQUESTED"));
    expect(review?.body).toContain("❌ feature file exists: no test proves it"); // per-criterion verdict
    expect(review?.body).toContain("Add a test that proves the feature file exists."); // feedback
    expect(prComments[0]).toBe(review?.body); // same verdict posted on the PR
    expect(merged).toHaveLength(0); // no approval → no auto-merge

    // Attempt 2: the reviewer approves. The change is low-risk (one tiny file, low-risk issue),
    // checks are green and the production smoke passes → squash-merge and issue → done (PM-25).
    verdict = {
      verdict: "approve",
      criteria: [{ verdict: "pass", text: "feature file exists: feature.test asserts it" }],
    };
    expect((await loop()).finished).toEqual({ succeeded: 1 });

    after = await owner.getIssue(issue.ref);
    expect(after.state).toBe("done");
    expect(after.attemptCount).toBe(1); // approvals don't burn attempts
    expect(merged).toEqual(["https://github.com/o/r/pull/7"]); // approval + low risk + green → merge
    const allComments = await owner.listComments(issue.ref);
    const approved = allComments.find((c) => c.body.includes("APPROVED"));
    expect(approved?.body).toContain("✅ feature file exists: feature.test asserts it");
    expect(allComments.some((c) => c.body.includes("Auto-merged ✅"))).toBe(true);

    await close();
  }, 60_000);
});
