#!/usr/bin/env node
// Fake `claude` CLI for the PM-56 chat-MCP invocation tests. Behaviour controlled by
// FAKE_CLAUDE_CHAT_MODE. Reports the exact argv + MCP config it was called with so tests can
// assert the invocation never grants a non-PM tool.
import { readFileSync, statSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_CHAT_MODE ?? "ok";
const report = process.env.FAKE_CLAUDE_CHAT_REPORT;

const mcpIdx = args.indexOf("--mcp-config");
let mcp = null;
if (mcpIdx >= 0) {
  const p = args[mcpIdx + 1];
  mcp = { path: p, mode: (statSync(p).mode & 0o777).toString(8), json: JSON.parse(readFileSync(p, "utf8")) };
}
if (report) {
  writeFileSync(
    report,
    JSON.stringify({
      args,
      mcp,
      sawAnthropicKey: Object.keys(process.env).some((k) => k.startsWith("ANTHROPIC_")),
    }),
  );
}

const out = (o) => console.log(JSON.stringify(o));
out({
  type: "system",
  subtype: "init",
  model: "claude-chat-test",
  apiKeySource: mode === "apikey" ? "ANTHROPIC_API_KEY" : "none",
});

if (mode === "error") {
  out({ type: "result", subtype: "error_max_turns", is_error: true, result: "ran out of turns", usage: {} });
  process.exit(1);
}
if (mode === "logged-out") {
  out({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Not logged in · Please run /login",
    usage: {},
  });
  process.exit(1);
}
if (mode === "bad-json") {
  out({ type: "result", subtype: "success", is_error: false, result: "not json at all", usage: {} });
  process.exit(0);
}

// Simulate a tool-using transcript: the model looks up an issue via a read-only MCP tool first.
out({
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "mcp__pm__get_issue", input: { ref: "PM-12" } }] },
});

const payload =
  mode === "actions"
    ? {
        message: "PM-12 is blocked; want me to reset its attempts?",
        actions: [{ kind: "reset_attempts", ref: "PM-12" }],
      }
    : { message: "PM-12 is in review, assigned to agent:worker.", actions: [] };

out({
  type: "result",
  subtype: "success",
  is_error: false,
  result: JSON.stringify(payload),
  usage: { input_tokens: 10, output_tokens: 5 },
});
process.exit(0);
