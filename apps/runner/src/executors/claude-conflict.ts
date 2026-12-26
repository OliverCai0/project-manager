/**
 * Focused Claude agent for the PR keeper's conflict-resolution step (PM-62). Same tool policy as
 * a normal worker run (claude.ts's ALLOWED_TOOLS/DISALLOWED_TOOLS) — this is just a narrower
 * prompt: resolve the merge-conflict markers `git merge` already left in the worktree, nothing
 * else. Whether it actually succeeded is verified independently by the caller (remaining conflict
 * markers, files touched outside the conflict set) — this step only reports a hard failure
 * (crash, auth error, stall/timeout).
 */

import type { RunUsage } from "@pm/sdk";
import type { Logger } from "../types";
import { exec } from "../workspace/exec";
import { ALLOWED_TOOLS, agentInvocation } from "./claude";
import { CLAUDE_BIN, claudeEnv } from "./claude-cli";
import { isAuthError, parseStreamLine, type StreamState } from "./claude-stream";

export function buildConflictPrompt(opts: {
  issueRef: string;
  prNumber: number;
  conflictFiles: string[];
}): string {
  return [
    `You are resolving a merge conflict on the pull request for issue ${opts.issueRef} (PR #${opts.prNumber}), in the current directory (a git worktree mid-merge, started by \`git merge\`).`,
    "",
    "## Conflicting files",
    opts.conflictFiles.map((f) => `- ${f}`).join("\n"),
    "",
    "## Rules",
    "- Resolve every conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) in the files above, preserving the intent of BOTH sides — never just pick one side wholesale and discard the other's change.",
    "- Make NO other changes. This is a merge-conflict fix, not a chance to refactor, reformat, or add features.",
    "- Do not modify any file outside the list above.",
    "- Do not weaken or delete an existing test to make the conflict go away.",
    "- Do not run `git add`, `git commit`, `git push`, or `gh` — the runner does that after checking your work.",
    "- If a conflict cannot be resolved safely, make no changes and explain why in your final message.",
    "",
    "End your final message with a short summary of what you changed (or why you could not resolve it).",
  ].join("\n");
}

export interface ResolveConflictsResult {
  ok: boolean;
  error?: string;
  /** PM-66: cost was incurred whether or not the resolution succeeded. */
  usage?: RunUsage;
}

export async function claudeResolveConflicts(opts: {
  dir: string;
  issueRef: string;
  prNumber: number;
  conflictFiles: string[];
  signal?: AbortSignal;
  log?: Logger;
}): Promise<ResolveConflictsResult> {
  const invocation = agentInvocation();
  const args = [
    "-p",
    buildConflictPrompt(opts),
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

  const state: StreamState = {};
  const r = await exec(CLAUDE_BIN(), args, {
    cwd: opts.dir,
    env: await claudeEnv(),
    signal: opts.signal,
    timeoutMs: invocation.timeoutMs,
    stallMs: invocation.stallMs,
    onLine: (line, stream) => {
      if (stream === "stderr") return;
      for (const e of parseStreamLine(line, state)) opts.log?.info(`conflict-resolve: ${e.message}`, e.data);
    },
  });
  const result = state.result;
  if (state.apiKeySource && state.apiKeySource !== "none") {
    return { ok: false, error: `refusing to use API key source "${state.apiKeySource}"` };
  }
  if (!result) {
    const minutes = (ms: number) => Math.round(ms / 60_000);
    return {
      ok: false,
      error:
        r.timedOut === "stall"
          ? `claude stalled: no output for ${minutes(invocation.stallMs)}m (exited ${r.code})`
          : r.timedOut === "hard-cap"
            ? `claude exceeded its ${minutes(invocation.timeoutMs)}m hard cap (exited ${r.code})`
            : `claude exited ${r.code} without a result: ${r.tail.slice(-500)}`,
    };
  }
  if (result.isError) {
    return {
      ok: false,
      error: isAuthError(result.text)
        ? `claude auth error: ${result.text}`
        : `agent error: ${result.text.slice(0, 1000)}`,
      usage: result.usage,
    };
  }
  return { ok: true, usage: result.usage };
}
