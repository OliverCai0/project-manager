/**
 * Chat that can act (PM-56): `claude -p` connected to the PM MCP server over a dedicated
 * **read-only** chat token, so it can look up live issues, runs, runners and docs. It runs with
 * no local file/shell tools — only the PM MCP read tools — and never writes directly: it answers
 * with a short message plus 0-5 structured `actions` the owner must separately confirm. This is
 * the primary path; `chat-poll.ts` falls back to the local model (PM-40) / one-shot `claude -p`
 * fallback (PM-42) when this throws (unavailable, not logged in, bad output).
 */
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunUsage } from "@pm/sdk";
import { ProposedActionSchema } from "@pm/shared";
import { z } from "zod";
import { CLAUDE_BIN, claudeEnv } from "../executors/claude-cli";
import { isAuthError, parseStreamLine, type StreamState } from "../executors/claude-stream";
import { exec } from "../workspace/exec";
import type { ChatContext } from "./chat-reply";
import { extractJson } from "./claude-fallback";
import type { ChatMessage } from "./ollama-client";

/** Only the PM MCP *read* tools. No local Read/Write/Bash/Glob/etc, no MCP write tools. */
export const CHAT_MCP_ALLOWED_TOOLS = [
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
export const CHAT_MCP_DISALLOWED_TOOLS = [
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

export const ChatMcpReplySchema = z.object({
  message: z.string().min(1).max(5000),
  /** Structured changes for the owner to confirm (PM-56) — empty when just answering. */
  actions: z.array(ProposedActionSchema).max(5).default([]),
});
export type ChatMcpReply = z.infer<typeof ChatMcpReplySchema> & {
  /** PM-66: logged, not persisted — chat isn't tied to a `runs` row. */
  usage?: RunUsage;
};

export function buildChatMcpSystemPrompt(ctx: ChatContext): string {
  return [
    `You are the in-app chat assistant for the "${ctx.appKey}" app, talking directly to the owner.`,
    "You have read-only tools (mcp__pm__*) to look up live issues, runs, runners and docs — use",
    "them instead of guessing; prefer live tool results over the summary below, which may be stale.",
    "You cannot change anything yourself. If the owner asks for a change, propose it as a",
    "structured action for them to confirm — never claim you already did it.",
    "Supported action kinds (set `actions` to an array of 0-5 of these; omit/empty if just",
    "answering — never invent a kind that isn't listed):",
    '- {"kind":"update_issue","ref":"PM-12","fields":{...partial issue fields except attemptCount/infraCancelCount...}}',
    '- {"kind":"add_comment","ref":"PM-12","body":"..."}',
    '- {"kind":"create_issue","draft":{"title":...,"description":...,"acceptanceCriteria":[...],"priority":0-4,"riskLevel":"low|medium|high","labels":[...],"dependencies":[...]}}',
    '- {"kind":"reset_attempts","ref":"PM-12"}',
    '- {"kind":"set_runner_pause","paused":true|false,"reason":"..."}',
    "Actions that would spend money are out of scope here — never propose one.",
    ctx.northStar ? `\n## North star\n${ctx.northStar.slice(0, 4000)}` : "",
    `\n## Open issues (may be stale — confirm with a tool call if it matters)\n${
      ctx.openIssues.length ? ctx.openIssues.map((i) => `- ${i.ref}: ${i.title}`).join("\n") : "(none)"
    }`,
    "\nAfter any tool calls, end your reply with ONLY a JSON object: " +
      '{"message": string, "actions": [...]}. No prose, no markdown fences.',
  ]
    .filter(Boolean)
    .join("\n");
}

export interface ChatMcpDeps {
  exec?: typeof exec;
  timeoutMs?: number;
  model?: string;
}

/** Throws on any failure (no token, process error, auth error, bad output) — callers fall back. */
export async function chatReplyViaClaudeMcp(
  conversation: ChatMessage[],
  context: ChatContext,
  apiUrl: string,
  chatMcpToken: string,
  workRoot: string,
  deps: ChatMcpDeps = {},
): Promise<ChatMcpReply> {
  if (!chatMcpToken) throw new Error("no chat MCP token configured");
  const run = deps.exec ?? exec;
  const transcript = conversation.map((m) => `${m.role}: ${m.content}`).join("\n\n");
  const prompt = [buildChatMcpSystemPrompt(context), "", "## Conversation", transcript].join("\n");

  await mkdir(workRoot, { recursive: true });
  const mcpPath = join(workRoot, `.mcp-chat-${process.pid}-${Date.now()}.json`);
  await writeFile(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        pm: {
          type: "http",
          url: `${apiUrl.replace(/\/$/, "")}/api/v1/mcp`,
          headers: { Authorization: `Bearer ${chatMcpToken}` },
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
      CHAT_MCP_ALLOWED_TOOLS.join(","),
      "--disallowedTools",
      CHAT_MCP_DISALLOWED_TOOLS.join(","),
      "--mcp-config",
      mcpPath,
      "--strict-mcp-config",
    ];
    if (deps.model) args.push("--model", deps.model);

    const state: StreamState = {};
    const r = await run(CLAUDE_BIN(), args, {
      cwd: process.cwd(),
      env: await claudeEnv(),
      timeoutMs: deps.timeoutMs ?? 60_000,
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
    return { ...ChatMcpReplySchema.parse(json), usage: result.usage };
  } finally {
    await rm(mcpPath, { force: true }).catch(() => {});
  }
}
