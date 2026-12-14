import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue, Run } from "@pm/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunnerConfig } from "../config";
import type { RunContext, RunnerApi } from "../types";
import { run } from "../workspace/exec";
import { buildPrompt, createClaudeExecutor, DISALLOWED_TOOLS, preflight } from "./claude";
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
  });

  afterEach(() => {
    for (const k of [
      "PM_CLAUDE_BIN",
      "FAKE_CLAUDE_REPORT",
      "FAKE_CLAUDE_MODE",
      "ANTHROPIC_API_KEY",
      "PM_RUNNER_TOKEN",
    ])
      delete process.env[k];
  });

  function ctx(labels: string[] = []) {
    const events: { type: string; message: string }[] = [];
    const config = {
      name: "mac",
      apiUrl: "https://pm.example",
      agentToken: "pm_agent_token",
      repos: { T1: clone },
      workRoot,
    } as unknown as RunnerConfig;
    const c: RunContext = {
      run: { id: "1234567890abcdef", attempt: 1 } as Run,
      issue: {
        ref: "T1-7",
        appKey: "T1",
        title: "Add feature",
        labels,
        acceptanceCriteria: "- file exists",
      } as unknown as Issue,
      config,
      api: { listComments: async () => [] } as unknown as RunnerApi,
      signal: new AbortController().signal,
      emit: (e) => events.push(e),
      setBranch: () => {},
      log: quiet,
    };
    return { c, events };
  }

  const executor = () =>
    createClaudeExecutor({
      validate: [{ cmd: "node", args: ["-e", "process.exit(0)"] }],
      openPr: async (o) => {
        prs.push(o);
        return "https://github.com/o/r/pull/7";
      },
    });

  it("runs the agent, validates, opens a PR with the agent's title/summary and usage", async () => {
    const { c, events } = ctx();
    const result = await executor()(c);
    expect(result).toMatchObject({ status: "succeeded", prUrl: "https://github.com/o/r/pull/7" });
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 50, model: "claude-test" });
    expect(prs[0]?.title).toBe("feat(core): add feature file (T1-7)");
    expect(prs[0]?.body).toContain("Added feature.txt");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["message", "tool", "validation"]));

    const r = JSON.parse(readFileSync(report, "utf8"));
    expect(r.sawAnthropicKey).toBe(false); // subscription only, never a metered key
    expect(r.sawRunnerToken).toBe(false);
    expect(r.args).toEqual(
      expect.arrayContaining(["-p", "--output-format", "stream-json", "--permission-mode", "acceptEdits"]),
    );
    // MCP config: agent token, 0600, outside the worktree, deleted afterwards
    expect(r.mcp.mode).toBe("600");
    expect(r.mcp.json.mcpServers.pm.url).toBe("https://pm.example/api/v1/mcp");
    expect(r.mcp.path.startsWith(r.cwd)).toBe(false);
    expect(existsSync(r.mcp.path)).toBe(false);
    // committed changes don't include the MCP config
    const files = await run("git", ["ls-tree", "-r", "--name-only", result.branch as string], origin);
    expect(files).toContain("feature.txt");
    expect(files).not.toContain(".mcp");
  });

  it("refuses a metered API key source", async () => {
    process.env.FAKE_CLAUDE_MODE = "apikey";
    const result = await executor()(ctx().c);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("refusing to use API key");
    expect(prs).toHaveLength(0);
  });

  it("reports auth errors clearly and preflight detects logged-out CLI", async () => {
    process.env.FAKE_CLAUDE_MODE = "logged-out";
    expect(await preflight()).toContain("not logged in");
    const result = await executor()(ctx().c);
    expect(result).toMatchObject({ status: "failed" });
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

  it("preflight passes when logged in", async () => {
    expect(await preflight()).toBeNull();
  });
});
