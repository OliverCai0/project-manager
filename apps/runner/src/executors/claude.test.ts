import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue, ResolvedAgentProfile, Run } from "@pm/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunnerConfig } from "../config";
import { isInfraError } from "../outcome";
import type { RunContext, RunnerApi } from "../types";
import { run } from "../workspace/exec";
import { failedBranchName } from "../workspace/pipeline";
import {
  ALLOWED_TOOLS,
  agentInvocation,
  buildPrompt,
  claudeAgentStep,
  createClaudeExecutor,
  DISALLOWED_TOOLS,
  preflight,
} from "./claude";
import { isAuthError, parseFinalMessage, parseStreamLine, type StreamState } from "./claude-stream";

const FAKE = fileURLToPath(new URL("../../test/fixtures/fake-claude.mjs", import.meta.url));
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe("stream parsing", () => {
  it("maps init, assistant text/tool use and result to events + usage", () => {
    const st: StreamState = {};
    expect(
      parseStreamLine(
        JSON.stringify({ type: "system", subtype: "init", model: "m", apiKeySource: "none" }),
        st,
      )[0]?.message,
    ).toContain("model m");
    const ev = parseStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "hi" },
            { type: "tool_use", name: "Bash", input: { command: "pnpm test" } },
          ],
        },
      }),
      st,
    );
    expect(ev.map((e) => [e.type, e.message])).toEqual([
      ["message", "hi"],
      ["tool", "Bash: pnpm test"],
    ]);
    parseStreamLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        total_cost_usd: 1.5,
        usage: { input_tokens: 3, output_tokens: 4 },
      }),
      st,
    );
    expect(st.result).toMatchObject({
      isError: false,
      usage: { inputTokens: 3, outputTokens: 4, costUsd: 1.5, model: "m" },
    });
    expect(parseStreamLine("not json", st)[0]).toMatchObject({ type: "log" });
  });

  it("surfaces permission denials as error events", () => {
    const st: StreamState = {};
    const ev = parseStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              is_error: true,
              content: "Permission to use Bash with command docker ps has been denied.",
            },
            { type: "tool_result", is_error: false, content: "ok" },
          ],
        },
      }),
      st,
    );
    expect(ev).toEqual([
      { type: "error", message: expect.stringContaining("denied: Permission to use Bash") },
    ]);
  });

  it("keeps agents off heavy commands and asks for a single final validate (PM-31)", () => {
    expect(DISALLOWED_TOOLS).toEqual(
      expect.arrayContaining(["Bash(pnpm test:critical:*)", "Bash(docker:*)", "Bash(npx playwright:*)"]),
    );
    const p = buildPrompt({ ref: "PM-1", title: "x" } as Issue, []);
    expect(p).toContain("ONCE at the end");
    expect(p).toContain("Never run `pnpm test:critical`");
  });

  it("tells the agent to ADD new E2E specs under tests/critical, leaving the run to CI (PM-44)", () => {
    const p = buildPrompt({ ref: "PM-1", title: "x" } as Issue, []);
    expect(p).toContain("put the new spec in `tests/critical/`");
    expect(p).toContain("`signedInPage` fixture");
    expect(p).toContain("CI and the preview deployment run the critical suite");
    expect(p).toContain("ADDING new test files under tests/critical/ is allowed");
    expect(p).toContain("never modify, rename, delete or weaken an existing critical test");
  });

  it("extracts TITLE and SUMMARY from the final message", () => {
    expect(parseFinalMessage("blah\nTITLE: feat: x (PM-1)\nSUMMARY: did a\nand b")).toEqual({
      title: "feat: x (PM-1)",
      summary: "did a\nand b",
    });
    expect(parseFinalMessage("just text").summary).toBe("just text");
  });

  it("detects auth errors", () => {
    expect(isAuthError("Not logged in · Please run /login")).toBe(true);
    expect(isAuthError("tests failed")).toBe(false);
  });

  it("agentInvocation: the claim-time profile sets model/timeout/extra tool denials, env is the fallback (PM-38)", () => {
    const env = { PM_CLAUDE_MODEL: "env-model", PM_AGENT_TIMEOUT_MS: "1234" };
    expect(agentInvocation(null, env)).toMatchObject({ model: "env-model", timeoutMs: 1234 });
    // No profile, no env override → a generous hard cap (default 120 min), not the old fixed 60 min (PM-46).
    expect(agentInvocation(undefined, {})).toMatchObject({ model: undefined, timeoutMs: 120 * 60_000 });
    const profile: ResolvedAgentProfile = {
      name: "small",
      model: "haiku",
      maxAgentMinutes: 30,
      reviewerModel: null,
      extraDisallowedTools: ["Bash(forbidden:*)"],
    };
    const inv = agentInvocation(profile, env);
    expect(inv).toMatchObject({ model: "haiku", timeoutMs: 30 * 60_000 });
    expect(inv.disallowedTools).toEqual([...DISALLOWED_TOOLS, "Bash(forbidden:*)"]);
  });

  it("agentInvocation: stall window defaults to PM_AGENT_STALL_MINUTES=15, overridable (PM-46)", () => {
    expect(agentInvocation(null, {})).toMatchObject({ stallMs: 15 * 60_000 });
    expect(agentInvocation(null, { PM_AGENT_STALL_MINUTES: "5" })).toMatchObject({ stallMs: 5 * 60_000 });
  });

  it("prompt carries issue context, rules, prior feedback; push/gh/curl are denied", () => {
    const p = buildPrompt(
      { ref: "PM-9", title: "Search", description: "desc", acceptanceCriteria: "- q works" } as Issue,
      [{ author: "agent:reviewer", body: "missing test for ranking" }],
    );
    expect(p).toContain("PM-9: Search");
    expect(p).toContain("- q works");
    expect(p).toContain("missing test for ranking");
    expect(p).toContain("AGENTS.md");
    expect(p).toContain("Do NOT push");
    expect(DISALLOWED_TOOLS).toEqual(
      expect.arrayContaining(["Bash(git push:*)", "Bash(gh:*)", "Bash(curl:*)"]),
    );
  });

  it("surfaces a previous attempt's preserved failed branch, and the agent may fetch/checkout it (PM-49)", () => {
    const failedBranch = failedBranchName("PM-49", "abcdef1234567890");
    const p = buildPrompt({ ref: "PM-49", title: "Fix it" } as Issue, [
      {
        author: "runner",
        body: [
          `**Run failed** (attempt 1) — work preserved on branch \`${failedBranch}\`: https://github.com/o/r/tree/${failedBranch}`,
          "**Why:** validation failed: pnpm validate (exit 1)",
          "The next attempt (or a human) may continue from this branch instead of starting over.",
        ].join("\n\n"),
      },
    ]);
    expect(p).toContain(failedBranch);
    expect(p).toContain("may continue from this branch instead of starting over");
    expect(ALLOWED_TOOLS).toEqual(expect.arrayContaining(["Bash(git fetch:*)", "Bash(git checkout:*)"]));
  });

  it("includes north star when provided", () => {
    const northStar = { title: "Vision", body: "Build the best product." };
    const p = buildPrompt({ ref: "PM-10", title: "Feature" } as Issue, [], northStar);
    expect(p).toContain("## North star");
    expect(p).toContain("Vision");
    expect(p).toContain("Build the best product.");
  });

  it("omits north star when not provided", () => {
    const p = buildPrompt({ ref: "PM-10", title: "Feature" } as Issue, [], null);
    expect(p).not.toContain("## North star");
  });

  it("truncates north star body to configured budget", () => {
    const longBody = "Start: " + "x".repeat(3000) + " :End";
    const northStar = { title: "Vision", body: longBody };
    const p = buildPrompt(
      { ref: "PM-10", title: "Feature" } as Issue,
      [],
      northStar,
      1000, // budget
    );
    expect(p).toContain("Start:");
    expect(p).not.toContain(":End");
    expect(p).toContain("x".repeat(100)); // first part is included
  });
});

describe("claude executor (fake claude binary + real git)", () => {
  let origin: string;
  let clone: string;
  let workRoot: string;
  let report: string;
  const prs: { title: string; body: string }[] = [];

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "pm-claude-"));
    origin = join(root, "origin.git");
    clone = join(root, "clone");
    workRoot = join(root, "work");
    report = join(root, "report.json");
    await run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
    await run("git", ["clone", "-q", origin, clone], root);
    await writeFile(join(clone, "AGENTS.md"), "rules\n");
    await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], clone);
    await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], clone);
    await run("git", ["push", "-q", "origin", "HEAD:main"], clone);
    process.env.PM_CLAUDE_BIN = FAKE;
    process.env.FAKE_CLAUDE_REPORT = report;
    process.env.ANTHROPIC_API_KEY = "sk-should-never-be-used";
    process.env.PM_RUNNER_TOKEN = "runner-secret";
    prs.length = 0;
    prComments.length = 0;
  });

  afterEach(() => {
    for (const k of [
      "PM_CLAUDE_BIN",
      "FAKE_CLAUDE_REPORT",
      "FAKE_CLAUDE_MODE",
      "FAKE_CLAUDE_REVIEW_MODE",
      "ANTHROPIC_API_KEY",
      "PM_RUNNER_TOKEN",
    ])
      delete process.env[k];
  });

  function ctx(labels: string[] = [], profile: ResolvedAgentProfile | null = null) {
    const events: { type: string; message: string }[] = [];
    const issueComments: string[] = [];
    const config = {
      name: "mac",
      apiUrl: "https://pm.example",
      agentToken: "pm_agent_token",
      repos: { T1: clone },
      workRoot,
    } as unknown as RunnerConfig;
    const c: RunContext = {
      run: { id: "1234567890abcdef", attempt: 1 } as Run,
      profile,
      issue: {
        ref: "T1-7",
        appKey: "T1",
        title: "Add feature",
        labels,
        acceptanceCriteria: "- file exists",
      } as unknown as Issue,
      config,
      api: {
        listComments: async () => [],
        addComment: async (_ref: string, input: { body: string }) => issueComments.push(input.body),
        listDocuments: async () => [],
        getDocument: async () => ({ body: "", title: "" }) as any,
      } as unknown as RunnerApi,
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
      setBranch: () => {},
      log: quiet,
    };
    return { c, events, issueComments };
  }

  const prComments: string[] = [];
  const executor = () =>
    createClaudeExecutor({
      validate: [{ cmd: "node", args: ["-e", "process.exit(0)"] }],
      openPr: async (o) => {
        prs.push(o);
        return "https://github.com/o/r/pull/7";
      },
      postPrComment: async (o) => {
        prComments.push(o.body);
      },
    });

  it("runs the agent, validates, opens a PR with the agent's title/summary and usage", async () => {
    const { c, events, issueComments } = ctx();
    const result = await executor()(c);
    expect(result).toMatchObject({ status: "succeeded", prUrl: "https://github.com/o/r/pull/7" });
    // usage = worker (100/50) + reviewer (20/10)
    expect(result.usage).toMatchObject({ inputTokens: 120, outputTokens: 60, model: "claude-test" });
    expect(prs[0]?.title).toBe("feat(core): add feature file (T1-7)");
    expect(prs[0]?.body).toContain("Added feature.txt");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["message", "tool", "validation"]));

    const r = JSON.parse(readFileSync(report, "utf8"));
    expect(r.sawAnthropicKey).toBe(false); // subscription only, never a metered key
    expect(r.sawRunnerToken).toBe(false);
    expect(r.args).toEqual(
      expect.arrayContaining(["-p", "--output-format", "stream-json", "--permission-mode", "acceptEdits"]),
    );
    expect(r.args).not.toContain("--model"); // no profile, no env override → CLI default
    // MCP config: agent token, 0600, outside the worktree, deleted afterwards
    expect(r.mcp.mode).toBe("600");
    expect(r.mcp.json.mcpServers.pm.url).toBe("https://pm.example/api/v1/mcp");
    expect(r.mcp.path.startsWith(r.cwd)).toBe(false);
    expect(existsSync(r.mcp.path)).toBe(false);
    // committed changes don't include the MCP config
    const files = await run("git", ["ls-tree", "-r", "--name-only", result.branch as string], origin);
    expect(files).toContain("feature.txt");
    expect(files).not.toContain(".mcp");

    // the reviewer ran read-only (no edit permissions, no MCP config) and approved on the PR + issue
    const rv = JSON.parse(readFileSync(`${report}.review`, "utf8"));
    expect(rv.args).not.toContain("--permission-mode");
    expect(rv.args).not.toContain("--mcp-config");
    expect(rv.sawAnthropicKey).toBe(false);
    expect(prComments[0]).toContain("APPROVED");
    expect(prComments[0]).toContain("✅");
    expect(issueComments[0]).toBe(prComments[0]);
  });

  it("applies the claim-time profile: --model + extra disallowed tools for the worker, reviewer model for the reviewer (PM-38)", async () => {
    const { c } = ctx([], {
      name: "small",
      model: "haiku",
      maxAgentMinutes: 5,
      reviewerModel: "sonnet",
      extraDisallowedTools: ["Bash(forbidden:*)"],
    });
    const result = await executor()(c);
    expect(result.status).toBe("succeeded");

    const r = JSON.parse(readFileSync(report, "utf8"));
    expect(r.args[r.args.indexOf("--model") + 1]).toBe("haiku");
    const disallowed = r.args[r.args.indexOf("--disallowedTools") + 1];
    expect(disallowed).toContain("Bash(forbidden:*)"); // profile extras…
    expect(disallowed).toContain("Bash(git push:*)"); // …appended to the built-in denials

    const rv = JSON.parse(readFileSync(`${report}.review`, "utf8"));
    expect(rv.args[rv.args.indexOf("--model") + 1]).toBe("sonnet");
  });

  it("reviewer 'request changes' fails the run with the feedback, after the PR is opened", async () => {
    process.env.FAKE_CLAUDE_REVIEW_MODE = "request";
    const { c, issueComments } = ctx();
    const result = await executor()(c);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("reviewer requested changes");
    expect(result.error).toContain("Add a test");
    expect(result.prUrl).toBe("https://github.com/o/r/pull/7");
    expect(issueComments[0]).toContain("CHANGES REQUESTED");
    expect(issueComments[0]).toContain("❌ file exists");
    expect(prComments[0]).toBe(issueComments[0]);
  });

  it("refuses a metered API key source", async () => {
    process.env.FAKE_CLAUDE_MODE = "apikey";
    const result = await executor()(ctx().c);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("refusing to use API key");
    expect(prs).toHaveLength(0);
  });

  it("reports auth errors clearly, classified as infra (cancelled, not failed — PM-46); preflight detects logged-out CLI", async () => {
    process.env.FAKE_CLAUDE_MODE = "logged-out";
    expect(await preflight()).toContain("not logged in");
    const result = await executor()(ctx().c);
    expect(result).toMatchObject({ status: "cancelled" });
    expect(result.error).toContain("claude auth error");
  });

  it("agent errors fail the run without a PR", async () => {
    process.env.FAKE_CLAUDE_MODE = "error";
    const result = await executor()(ctx().c);
    expect(result.error).toContain("ran out of turns");
    expect(prs).toHaveLength(0);
  });

  it("protected-path edits by the agent fail the run", async () => {
    process.env.FAKE_CLAUDE_MODE = "protected";
    const result = await executor()(ctx().c);
    expect(result.status).toBe("failed");
    expect(result.error).toContain(".github/ci.yml");
    expect(prs).toHaveLength(0);
  });

  it("preflight times out instead of hanging (e.g. pending keychain dialog under launchd)", async () => {
    process.env.FAKE_CLAUDE_MODE = "hang";
    process.env.PM_PREFLIGHT_TIMEOUT_MS = "500";
    try {
      const started = Date.now();
      expect(await preflight()).toContain("timed out");
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      delete process.env.PM_PREFLIGHT_TIMEOUT_MS;
    }
  });

  it("preflight passes when logged in", async () => {
    expect(await preflight()).toBeNull();
  });

  it("kills a stalled agent (no stream event for the stall window) and classifies it as infra (PM-46)", async () => {
    await mkdir(workRoot, { recursive: true });
    process.env.FAKE_CLAUDE_MODE = "hang"; // never writes anything at all
    process.env.PM_AGENT_STALL_MINUTES = "0.002"; // ~120ms: fast but real
    try {
      const started = Date.now();
      const result = await claudeAgentStep(ctx().c, clone);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("stalled");
      expect(isInfraError(result.error ?? "")).toBe(true);
    } finally {
      delete process.env.PM_AGENT_STALL_MINUTES;
    }
  });

  it("does not kill a slowly-progressing agent that keeps emitting stream events (PM-46)", async () => {
    await mkdir(workRoot, { recursive: true });
    process.env.FAKE_CLAUDE_MODE = "slow";
    process.env.FAKE_CLAUDE_SLOW_DELAY_MS = "40";
    process.env.FAKE_CLAUDE_SLOW_STEPS = "4"; // ~160ms total; every gap is well under the stall window
    process.env.PM_AGENT_STALL_MINUTES = "0.01"; // ~600ms, longer than any single gap
    try {
      const result = await claudeAgentStep(ctx().c, clone);
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("never stalled");
    } finally {
      delete process.env.FAKE_CLAUDE_SLOW_DELAY_MS;
      delete process.env.FAKE_CLAUDE_SLOW_STEPS;
      delete process.env.PM_AGENT_STALL_MINUTES;
    }
  });
});
