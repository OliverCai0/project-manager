/**
 * The director's "brain" (PM-27): `claude -p` connected to the PM MCP server over a dedicated
 * **read-only** token (same shape as the chat assistant's, PM-56), given a snapshot of the board
 * and recent runs and told to read the vision/roadmap docs itself via `mcp__pm__get_doc`. It
 * proposes next issues and re-prioritizations but never writes anything — `../director.ts`
 * applies the result deterministically (its own duplicate check, a hard cap on new issues, and
 * the digest, which is computed from data, not asked of the model).
 */
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IssueDraftSchema, Priority } from "@pm/shared";
import { z } from "zod";
import type { DirectorPlan, DirectorPlanContext } from "../director";
import { CLAUDE_BIN, claudeEnv } from "../executors/claude-cli";
import { isAuthError, parseStreamLine, type StreamState } from "../executors/claude-stream";
import { exec } from "../workspace/exec";
import { extractJson } from "./claude-fallback";

/** Only the PM MCP *read* tools — no local file/shell tools, no MCP write tools. */
export const DIRECTOR_MCP_ALLOWED_TOOLS = [
  "mcp__pm__whoami",
  "mcp__pm__list_apps",
  "mcp__pm__get_app",
  "mcp__pm__list_docs",
  "mcp__pm__get_doc",
  "mcp__pm__list_issues",
  "mcp__pm__next_issues",
  "mcp__pm__get_issue",
  "mcp__pm__get_issue_activity",
  "mcp__pm__list_runs",
  "mcp__pm__get_run",
  "mcp__pm__list_runners",
  "mcp__pm__get_pause_state",
];

/** Defense in depth: explicitly deny every local tool and every PM MCP *write* tool. */
export const DIRECTOR_MCP_DISALLOWED_TOOLS = [
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LS",
  "TodoWrite",
  "WebSearch",
  "WebFetch",
  "Task",
  "Bash",
  "mcp__pm__create_app",
  "mcp__pm__upsert_doc",
  "mcp__pm__create_issue",
  "mcp__pm__update_issue",
  "mcp__pm__add_comment",
  "mcp__pm__add_dependency",
  "mcp__pm__remove_dependency",
];

export const DirectorPlanSchema = z.object({
  newIssues: z.array(IssueDraftSchema).max(20).default([]),
  reprioritizations: z
    .array(z.object({ ref: z.string().min(1).max(50), priority: Priority }))
    .max(50)
    .default([]),
});

export function buildDirectorSystemPrompt(ctx: DirectorPlanContext, maxNewIssues: number): string {
  const boardLines = ctx.issues
    .slice(0, 100)
    .map(
      (i) =>
        `- ${i.ref} [${i.state}] p${i.priority}${i.labels.length ? ` (${i.labels.join(",")})` : ""} ${i.title}`,
    )
    .join("\n");
  const runLines = ctx.recentRuns
    .slice(0, 30)
    .map((r) => `- ${r.issueRef} ${r.status}${r.error ? `: ${r.error.slice(0, 200)}` : ""}`)
    .join("\n");
  return [
    `You are the director/planner agent for the "${ctx.appKey}" app — a personal software-factory`,
    "control plane that is itself the first product it manages (dogfooding). Your job each run is",
    "to keep the backlog moving toward the roadmap without creating duplicate or busywork issues.",
    'Read the vision and roadmap documents first (mcp__pm__get_doc with slug "vision" and',
    '"roadmap"), then use mcp__pm__list_issues / mcp__pm__next_issues / mcp__pm__list_runs /',
    "mcp__pm__get_issue_activity to understand what's already in flight before proposing anything.",
    "",
    "## Current board (may be incomplete — confirm with a tool call if it matters)",
    boardLines || "(no issues yet)",
    "",
    "## Recent runs",
    runLines || "(none)",
    "",
    "## What to produce",
    `- newIssues: the highest-leverage next issues to move the roadmap forward. At most ${maxNewIssues}` +
      " — fewer is fine, zero is fine if the backlog is already well-stocked. Each needs a clear" +
      " title, a description, specific testable acceptanceCriteria, a priority 0-4, a riskLevel," +
      ' labels, and dependencies as free-text refs (e.g. "PM-12" or an exact existing title) —' +
      " only reference issues that already exist or that you are also proposing in this batch.",
    "- Never propose an issue whose title duplicates one already on the board, in any state —" +
      " check the board above and with list_issues/next_issues first. (The caller re-checks this" +
      " independently and will drop duplicates and anything past the cap, so when in doubt, omit.)",
    "- reprioritizations: {ref, priority} for existing issues whose priority should change given" +
      " the roadmap's current focus. Omit anything you're not confident about.",
    "",
    "## Rules",
    "- Read-only: you cannot create, update, or comment on anything yourself — this is a proposal" +
      " the caller applies deterministically.",
    "- Every proposed issue needs acceptance criteria specific enough that a reviewer can check" +
      " them off one by one.",
    "",
    "## Final message format",
    "End with ONLY a JSON object, no prose, no markdown fences:",
    '{"newIssues": [...], "reprioritizations": [{"ref": "PM-12", "priority": 2}]}',
  ].join("\n");
}

export interface DirectorPlanDeps {
  exec?: typeof exec;
  timeoutMs?: number;
  model?: string;
}

/** Throws on any failure (no token, process error, auth error, bad output) — callers decide the fallback. */
export async function planNextIssuesViaClaudeMcp(
  ctx: DirectorPlanContext,
  maxNewIssues: number,
  apiUrl: string,
  directorMcpToken: string,
  workRoot: string,
  deps: DirectorPlanDeps = {},
): Promise<DirectorPlan> {
  if (!directorMcpToken) throw new Error("no director MCP token configured");
  const run = deps.exec ?? exec;
  const prompt = buildDirectorSystemPrompt(ctx, maxNewIssues);

  await mkdir(workRoot, { recursive: true });
  const mcpPath = join(workRoot, `.mcp-director-${process.pid}-${Date.now()}.json`);
  await writeFile(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        pm: {
          type: "http",
          url: `${apiUrl.replace(/\/$/, "")}/api/v1/mcp`,
          headers: { Authorization: `Bearer ${directorMcpToken}` },
        },
      },
    }),
    { mode: 0o600 },
  );
  await chmod(mcpPath, 0o600);

  try {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowedTools",
      DIRECTOR_MCP_ALLOWED_TOOLS.join(","),
      "--disallowedTools",
      DIRECTOR_MCP_DISALLOWED_TOOLS.join(","),
      "--mcp-config",
      mcpPath,
      "--strict-mcp-config",
    ];
    if (deps.model) args.push("--model", deps.model);

    const state: StreamState = {};
    const r = await run(CLAUDE_BIN(), args, {
      cwd: process.cwd(),
      env: await claudeEnv(),
      timeoutMs: deps.timeoutMs ?? 5 * 60_000,
      onLine: (line) => {
        parseStreamLine(line, state);
      },
    });
    if (state.apiKeySource && state.apiKeySource !== "none") {
      throw new Error(`refusing to use API key source "${state.apiKeySource}"`);
    }
    const result = state.result;
    if (!result) throw new Error(`claude exited ${r.code} without a result: ${r.tail.slice(-500)}`);
    if (result.isError) {
      throw new Error(
        isAuthError(result.text)
          ? `claude auth error: ${result.text}`
          : `claude error: ${result.text.slice(0, 500)}`,
      );
    }
    const json = JSON.parse(extractJson(result.text));
    return { ...DirectorPlanSchema.parse(json), usage: result.usage };
  } finally {
    await rm(mcpPath, { force: true }).catch(() => {});
  }
}
