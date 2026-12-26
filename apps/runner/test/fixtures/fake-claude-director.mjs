#!/usr/bin/env node
// Fake `claude` CLI for the PM-27 director-MCP invocation tests. Behaviour controlled by
// FAKE_CLAUDE_DIRECTOR_MODE. Reports the exact argv + MCP config it was called with so tests can
// assert the invocation never grants a non-PM or write tool.
import { readFileSync, statSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_DIRECTOR_MODE ?? "ok";
const report = process.env.FAKE_CLAUDE_DIRECTOR_REPORT;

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
  model: "claude-director-test",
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

// Simulate a tool-using transcript: the model reads the roadmap before proposing anything.
out({
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "mcp__pm__get_doc", input: { slug: "roadmap" } }] },
});

const payload =
  mode === "plan"
    ? {
        newIssues: [
          {
            title: "Add token management UI",
            description: "Create/revoke tokens, show last used.",
            acceptanceCriteria: ["Owner can create a token", "Owner can revoke a token"],
            priority: 3,
            riskLevel: "low",
            labels: ["ui"],
            dependencies: [],
          },
        ],
        reprioritizations: [{ ref: "PM-12", priority: 1 }],
      }
    : { newIssues: [], reprioritizations: [] };

out({
  type: "result",
  subtype: "success",
  is_error: false,
  result: JSON.stringify(payload),
  usage: { input_tokens: 10, output_tokens: 5 },
});
process.exit(0);
