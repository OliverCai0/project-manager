/**
 * Parses Claude Code `--output-format stream-json --verbose` lines into run events + a result.
 * Pure (no I/O) so it can be unit-tested against recorded output.
 */
import type { RunEventInput, RunUsage } from "@pm/sdk";

export interface ClaudeResult {
  isError: boolean;
  text: string;
  usage: RunUsage;
  model?: string;
  numTurns?: number;
}

export interface StreamState {
  model?: string;
  apiKeySource?: string;
  result?: ClaudeResult;
}

const clip = (s: string, n = 2000) => (s.length > n ? `${s.slice(0, n)}…` : s);

function describeToolUse(name: string, input: Record<string, unknown>): string {
  if (name === "Bash" && typeof input.command === "string") return `Bash: ${clip(input.command, 300)}`;
  for (const k of ["file_path", "path", "pattern", "url", "query"]) {
    if (typeof input[k] === "string") return `${name}: ${clip(String(input[k]), 300)}`;
  }
  return name;
}

/** Returns the events produced by one stream line (and updates `state`). Unknown lines are ignored. */
export function parseStreamLine(line: string, state: StreamState): RunEventInput[] {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(line);
  } catch {
    return line.trim() ? [{ type: "log", message: clip(line, 500) }] : [];
  }
  const events: RunEventInput[] = [];
  switch (d.type) {
    case "system":
      if (d.subtype === "init") {
        state.model = d.model as string | undefined;
        state.apiKeySource = d.apiKeySource as string | undefined;
        events.push({
          type: "status",
          message: `agent session started (model ${state.model ?? "?"})`,
          data: { apiKeySource: state.apiKeySource, tools: (d.tools as unknown[] | undefined)?.length },
        });
      }
      break;
    case "assistant": {
      const content = ((d.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
      for (const c of content) {
        if (c.type === "text" && typeof c.text === "string" && c.text.trim()) {
          events.push({ type: "message", message: clip(c.text) });
        } else if (c.type === "tool_use") {
          events.push({
            type: "tool",
            message: describeToolUse(String(c.name), (c.input as Record<string, unknown>) ?? {}),
          });
        }
      }
      break;
    }
    case "user": {
      // Surface permission denials so the timeline doesn't make denied commands look executed.
      const content = ((d.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
      for (const c of content) {
        if (c?.type !== "tool_result" || !c.is_error) continue;
        const text = typeof c.content === "string" ? c.content : JSON.stringify(c.content ?? "");
        if (/has been denied|permission/i.test(text))
          events.push({ type: "error", message: `denied: ${clip(text, 300)}` });
      }
      break;
    }
    case "result": {
      const u = (d.usage ?? {}) as Record<string, number>;
      state.result = {
        isError: Boolean(d.is_error) || d.subtype !== "success",
        text: typeof d.result === "string" ? d.result : "",
        model: state.model,
        numTurns: d.num_turns as number | undefined,
        usage: {
          inputTokens: u.input_tokens ?? 0,
          outputTokens: u.output_tokens ?? 0,
          cacheReadTokens: u.cache_read_input_tokens ?? 0,
          cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
          // With a subscription this is a notional cost reported by the CLI, not a charge.
          costUsd: typeof d.total_cost_usd === "number" ? d.total_cost_usd : undefined,
          durationMs: d.duration_ms as number | undefined,
          model: state.model,
        },
      };
      events.push({
        type: state.result.isError ? "error" : "status",
        message: state.result.isError ? `agent error: ${clip(state.result.text, 500)}` : "agent finished",
        data: { turns: state.result.numTurns, usage: state.result.usage },
      });
      break;
    }
  }
  return events;
}

/** Pull "TITLE: …" and the text after "SUMMARY:" out of the agent's final message. */
export function parseFinalMessage(text: string): { title?: string; summary: string } {
  const title = /^\s*TITLE:\s*(.+)$/m.exec(text)?.[1]?.trim();
  const summaryMatch = /SUMMARY:\s*([\s\S]+)$/m.exec(text);
  const summary = (summaryMatch?.[1] ?? text).replace(/^\s*TITLE:.*$/m, "").trim();
  return { title: title?.slice(0, 200), summary: clip(summary, 6000) };
}

const AUTH_ERROR = /not logged in|please run \/login|invalid api key|authentication/i;
export function isAuthError(text: string): boolean {
  return AUTH_ERROR.test(text);
}
