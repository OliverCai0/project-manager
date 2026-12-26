/**
 * Claude Code executor: runs `claude -p` headless inside the run's worktree, wrapped by the
 * runner pipeline (validation, protected paths, push, PR are enforced outside the agent).
 *
 * Cost safety: ANTHROPIC_* env vars are stripped so the CLI can only use the owner's logged-in
 * subscription — never a metered API key.
 */
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Issue, ResolvedAgentProfile } from "@pm/sdk";
import type { Executor, RunContext } from "../types";
import { exec } from "../workspace/exec";
import { type AgentStepResult, type PipelineDeps, runPipeline } from "../workspace/pipeline";
import { CLAUDE_BIN, claudeEnv, readClaudeOauthToken } from "./claude-cli";
import { isAuthError, parseFinalMessage, parseStreamLine, type StreamState } from "./claude-stream";
import { claudeReviewStep } from "./reviewer";

/** Tools the agent may use. Anything not listed is denied in headless mode. */
export const ALLOWED_TOOLS = [
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "Glob",
  "Grep",
  "LS",
  "TodoWrite",
  "WebSearch",
  "WebFetch",
  "Bash(pnpm:*)",
  "Bash(node:*)",
  "Bash(npx tsc:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git fetch:*)",
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(ls:*)",
  "Bash(cat:*)",
  "Bash(head:*)",
  "Bash(tail:*)",
  "Bash(grep:*)",
  "Bash(find:*)",
  "Bash(wc:*)",
  "Bash(mkdir:*)",
  "mcp__pm__get_issue",
  "mcp__pm__list_issues",
  "mcp__pm__get_issue_activity",
  "mcp__pm__add_comment",
  "mcp__pm__create_issue",
];

/** Explicitly denied even if a broader rule would allow them. The runner pushes and opens PRs. */
export const DISALLOWED_TOOLS = [
  // Heavy / out-of-scope for the agent (PM-31): the runner, CI and preview checks run these.
  "Bash(pnpm test:critical:*)",
  "Bash(pnpm exec playwright:*)",
  "Bash(npx playwright:*)",
  "Bash(pnpm dev:*)",
  "Bash(pnpm start:*)",
  "Bash(docker:*)",
  "Bash(git push:*)",
  "Bash(git remote:*)",
  "Bash(git reset --hard:*)",
  "Bash(gh:*)",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "Bash(rm -rf:*)",
  "Bash(sudo:*)",
  "Bash(pnpm publish:*)",
  "Bash(npm publish:*)",
  "mcp__pm__update_issue",
];

/**
 * Model / timeout / tool policy for the agent step (PM-38): the claim-time profile wins,
 * PM_CLAUDE_MODEL / PM_AGENT_TIMEOUT_MS env vars are the fallback, then built-in defaults.
 *
 * Two independent timeouts (PM-46): `timeoutMs` is a generous hard wall-clock cap (the fixed
 * 60-min timeout used to kill agents that were merely slow between trivial tool calls, not
 * actually stuck); `stallMs` kills the agent only once it goes silent — no stream event at all —
 * for `PM_AGENT_STALL_MINUTES` (default 15).
 */
export function agentInvocation(
  profile?: ResolvedAgentProfile | null,
  env: NodeJS.ProcessEnv = process.env,
): { model: string | undefined; timeoutMs: number; stallMs: number; disallowedTools: string[] } {
  return {
    model: profile?.model ?? env.PM_CLAUDE_MODEL,
    timeoutMs: profile?.maxAgentMinutes
      ? profile.maxAgentMinutes * 60_000
      : Number(env.PM_AGENT_TIMEOUT_MS ?? 120 * 60_000),
    stallMs: Number(env.PM_AGENT_STALL_MINUTES ?? 15) * 60_000,
    disallowedTools: [...DISALLOWED_TOOLS, ...(profile?.extraDisallowedTools ?? [])],
  };
}

export interface NorthStar {
  title: string;
  body: string;
}

export function buildPrompt(
  issue: Issue,
  comments: { author: string; body: string }[],
  northStar?: NorthStar | null,
  northStarBudget = 2000,
): string {
  const prior = comments
    .slice(-10)
    .map((c) => `- **${c.author}**: ${c.body.slice(0, 1500)}`)
    .join("\n");
  const northStarSection = northStar
    ? `\n## North star\n${northStar.title}\n\n${northStar.body.slice(0, northStarBudget)}`
    : "";
  return [
    `You are an autonomous software engineer working on issue **${issue.ref}: ${issue.title}** in the current directory (a fresh git worktree on its own branch).`,
    "",
    "## Issue",
    issue.description?.trim() || "(no description)",
    "",
    "## Acceptance criteria",
    issue.acceptanceCriteria?.trim() ||
      "(none given — infer minimal, testable criteria and state them in your summary)",
    northStarSection,
    prior ? `\n## Previous comments (including feedback from earlier attempts)\n${prior}` : "",
    "",
    "## Rules",
    "- Read AGENTS.md first and follow it exactly. The repository is PUBLIC: never write secrets.",
    "- Implement the change with tests that prove each acceptance criterion.",
    "- While iterating, run only targeted checks for the packages you touch, e.g. `pnpm --filter @pm/api test` or `pnpm --filter @pm/web typecheck`.",
    "- Run the full `pnpm validate` ONCE at the end (not repeatedly) and fix every failure. The runner re-runs validation and rejects the run if it fails.",
    "- Never run `pnpm test:critical`, Playwright, dev/start servers or docker: they are heavy and run in CI and on the preview deployment instead. Memory on this machine is shared with the owner.",
    "- When an acceptance criterion needs an E2E test, put the new spec in `tests/critical/` using the `signedInPage` fixture (see `tests/critical/fixtures.ts`); don't run it locally — CI and the preview deployment run the critical suite on your PR.",
    "- Commit your work with git (any number of commits). Do NOT push, do NOT open a PR, do NOT change issue state — the runner does that.",
    "- If a previous comment mentions a branch preserved from a failed attempt (`failed/<ref>-<run>`), that attempt's work was not lost: `git fetch origin <branch>` and reuse what applies (e.g. `git show <branch>:<path>`) instead of starting over.",
    "- Do not modify protected paths (existing files in tests/critical, .github, AGENTS.md, configs, existing migrations) unless the issue explicitly asks for it. ADDING new test files under tests/critical/ is allowed and encouraged; never modify, rename, delete or weaken an existing critical test.",
    `- You may use the \`pm\` MCP tools to read related issues and to comment on ${issue.ref} if you need to record a decision or a question for the owner.`,
    "- If the task is impossible or unclear, make no changes and explain why in your summary.",
    "",
    "## Final message format",
    "End with exactly:",
    "TITLE: <conventional-commit style PR title, e.g. feat(web): add X (PM-12)>",
    "SUMMARY: <what you changed, how each acceptance criterion is verified (test names), and anything the reviewer should know>",
  ].join("\n");
}

/** Preflight: is the CLI installed and logged in (interactively or via a long-lived oauth token)? */
export async function preflight(): Promise<string | null> {
  const { token, problem: tokenProblem } = await readClaudeOauthToken();
  if (tokenProblem) return tokenProblem;
  try {
    // Under launchd the first keychain read can block on a macOS permission dialog: never hang.
    const timeoutMs = Number(process.env.PM_PREFLIGHT_TIMEOUT_MS ?? 20_000);
    const started = Date.now();
    const r = await exec(CLAUDE_BIN(), ["auth", "status"], {
      cwd: process.cwd(),
      env: await claudeEnv(),
      timeoutMs,
    });
    if (r.code !== 0 && Date.now() - started >= timeoutMs - 50) {
      return `claude auth status timed out after ${Math.round(timeoutMs / 1000)}s (macOS keychain permission dialog waiting for "Always Allow"?)`;
    }
    const status = JSON.parse(r.stdout || "{}") as { loggedIn?: boolean };
    if (!status.loggedIn) {
      // A configured token that still fails is a distinct, owner-actionable problem from "never logged in".
      return token
        ? "Claude auth: token expired/invalid — run `claude setup-token` and update the keychain entry or token file"
        : "claude CLI is not logged in (run `claude` then /login with your subscription)";
    }
    return null;
  } catch (err) {
    return `claude CLI unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function claudeAgentStep(ctx: RunContext, dir: string): Promise<AgentStepResult> {
  const comments = await ctx.api.listComments(ctx.issue.ref).catch(() => []);
  let northStar: NorthStar | null = null;
  try {
    const docs = await ctx.api.listDocuments(ctx.issue.appKey, {
      kind: "north_star",
      status: "accepted",
      limit: 1,
    });
    if (docs.length > 0 && docs[0]) {
      northStar = { title: docs[0].title, body: docs[0].body };
    }
  } catch (err) {
    ctx.log.warn("Failed to fetch north star document", { error: String(err) });
  }

  // MCP config with the agent's own token lives OUTSIDE the worktree (never committed), 0600.
  const mcpPath = join(ctx.config.workRoot, `.mcp-${ctx.run.id}.json`);
  const agentToken = ctx.config.agentToken;
  const invocation = agentInvocation(ctx.profile);
  const args = [
    "-p",
    buildPrompt(ctx.issue, comments, northStar),
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    ALLOWED_TOOLS.join(","),
    "--disallowedTools",
    invocation.disallowedTools.join(","),
  ];
  if (invocation.model) args.push("--model", invocation.model);
  if (agentToken) {
    await writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          pm: {
            type: "http",
            url: `${ctx.config.apiUrl.replace(/\/$/, "")}/api/v1/mcp`,
            headers: { Authorization: `Bearer ${agentToken}` },
          },
        },
      }),
      { mode: 0o600 },
    );
    await chmod(mcpPath, 0o600);
    args.push("--mcp-config", mcpPath, "--strict-mcp-config");
  }

  const state: StreamState = {};
  try {
    const r = await exec(CLAUDE_BIN(), args, {
      cwd: dir,
      env: await claudeEnv({ PM_ISSUE_REF: ctx.issue.ref }),
      signal: ctx.signal,
      timeoutMs: invocation.timeoutMs,
      stallMs: invocation.stallMs,
      onLine: (line, stream) => {
        if (stream === "stderr") {
          if (line.trim()) ctx.emit({ type: "log", message: line.slice(0, 1000) });
          return;
        }
        for (const e of parseStreamLine(line, state)) ctx.emit(e);
      },
    });
    const result = state.result;
    if (state.apiKeySource && state.apiKeySource !== "none") {
      // Defense in depth: never run on a metered key.
      return { ok: false, summary: "", error: `refusing to use API key source "${state.apiKeySource}"` };
    }
    if (!result) {
      const minutes = (ms: number) => Math.round(ms / 60_000);
      const error =
        r.timedOut === "stall"
          ? `claude stalled: no output for ${minutes(invocation.stallMs)}m (exited ${r.code})`
          : r.timedOut === "hard-cap"
            ? `claude exceeded its ${minutes(invocation.timeoutMs)}m hard cap (exited ${r.code})`
            : `claude exited ${r.code} without a result: ${r.tail.slice(-500)}`;
      return { ok: false, summary: "", error };
    }
    if (result.isError) {
      return {
        ok: false,
        summary: "",
        error: isAuthError(result.text)
          ? `claude auth error: ${result.text}`
          : `agent error: ${result.text.slice(0, 1000)}`,
        usage: result.usage,
      };
    }
    const { title, summary } = parseFinalMessage(result.text);
    return { ok: true, title, summary, usage: result.usage };
  } finally {
    await rm(mcpPath, { force: true }).catch(() => {});
  }
}

/** Build the executor; overrides exist for tests (fake PR opener, quick validation). */
export function createClaudeExecutor(overrides: Partial<PipelineDeps> = {}): Executor {
  const executor: Executor = (ctx) =>
    runPipeline(ctx, { agent: claudeAgentStep, review: claudeReviewStep, ...overrides });
  executor.preflight = preflight;
  return executor;
}

export default createClaudeExecutor();
