#!/usr/bin/env node
// Fake `claude` CLI for runner tests. Behaviour controlled by FAKE_CLAUDE_MODE.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? "ok";
const report = process.env.FAKE_CLAUDE_REPORT;
const oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
// A long-lived oauth token (PM-54) authenticates even while the interactive login is absent
// ("logged-out"); "oauth-invalid" simulates a present-but-expired/invalid token that still fails.
const loggedIn = mode === "oauth-invalid" ? false : mode !== "logged-out" || Boolean(oauthToken);

if (args[0] === "auth" && args[1] === "status" && mode === "hang") {
  setTimeout(() => {}, 60_000); // simulates a pending keychain prompt
} else if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn, authMethod: oauthToken ? "oauth-token" : "claude.ai" }));
  process.exit(0);
}

// The worker run always passes --permission-mode; the read-only reviewer run never does.
const isReview = !args.includes("--permission-mode");

// A plain never-resolving promise trips Node's "unsettled top-level await" detector, which
// force-exits early (defeating the point of "hang"); a timer-backed wait keeps the event loop
// busy instead, so the process only ends when the test's exec() timeout/stall kill fires.
if (mode === "hang") await new Promise((resolve) => setTimeout(resolve, 24 * 60 * 60 * 1000));
const mcpIdx = args.indexOf("--mcp-config");
let mcp = null;
if (mcpIdx >= 0) {
  const { statSync } = await import("node:fs");
  const p = args[mcpIdx + 1];
  mcp = { path: p, mode: (statSync(p).mode & 0o777).toString(8), json: JSON.parse(readFileSync(p, "utf8")) };
}
if (report) {
  writeFileSync(
    isReview ? `${report}.review` : report,
    JSON.stringify({
      args,
      cwd: process.cwd(),
      sawAnthropicKey: Object.keys(process.env).some((k) => k.startsWith("ANTHROPIC_")),
      sawRunnerToken: Boolean(process.env.PM_RUNNER_TOKEN),
      sawOauthToken: Boolean(oauthToken),
      sawEnvScrub: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === "1",
      mcp,
    }),
  );
}
const out = (o) => console.log(JSON.stringify(o));
const modelIdx = args.indexOf("--model");
out({
  type: "system",
  subtype: "init",
  model: modelIdx >= 0 ? args[modelIdx + 1] : "claude-test",
  apiKeySource: mode === "apikey" ? "ANTHROPIC_API_KEY" : "none",
  tools: ["Read"],
});

if (!loggedIn) {
  out({
    type: "assistant",
    message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] },
  });
  out({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Not logged in · Please run /login",
    num_turns: 1,
    usage: {},
  });
  process.exit(1);
}
if (mode === "error") {
  out({
    type: "result",
    subtype: "error_max_turns",
    is_error: true,
    result: "ran out of turns",
    num_turns: 30,
    usage: { input_tokens: 5, output_tokens: 1 },
  });
  process.exit(1);
}

// PM-46: emits a steady trickle of stream events (never silent for long) before finishing
// successfully — proves stall detection doesn't kill an agent that is merely slow.
if (mode === "slow") {
  const delayMs = Number(process.env.FAKE_CLAUDE_SLOW_DELAY_MS ?? 40);
  const steps = Number(process.env.FAKE_CLAUDE_SLOW_STEPS ?? 4);
  for (let i = 0; i < steps; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    out({
      type: "assistant",
      message: { content: [{ type: "text", text: `still working (${i + 1}/${steps})` }] },
    });
  }
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "All done.\nTITLE: feat(core): slow but steady (T1-7)\nSUMMARY: Took a while but never stalled.",
    num_turns: steps,
    duration_ms: delayMs * steps,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  process.exit(0);
}

if (isReview) {
  // Reviewer behaviour, controlled by FAKE_CLAUDE_REVIEW_MODE: approve (default) | request | error.
  const rmode = process.env.FAKE_CLAUDE_REVIEW_MODE ?? "approve";
  out({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", name: "Bash", input: { command: "git diff origin/main...HEAD" } }],
    },
  });
  if (rmode === "error") {
    out({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      result: "review ran out of turns",
      num_turns: 30,
      usage: {},
    });
    process.exit(1);
  }
  const text =
    rmode === "request"
      ? "Reviewed the diff.\nVERDICT: REQUEST_CHANGES\nCRITERIA:\n- [fail] file exists: feature.txt was added but no test proves it\nFEEDBACK: Add a test that asserts feature.txt exists."
      : "Reviewed the diff.\nVERDICT: APPROVE\nCRITERIA:\n- [pass] file exists: feature.txt added in this diff";
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    num_turns: 3,
    duration_ms: 456,
    usage: { input_tokens: 20, output_tokens: 10 },
  });
  process.exit(0);
}

out({
  type: "assistant",
  message: {
    content: [
      { type: "text", text: "Reading AGENTS.md" },
      { type: "tool_use", name: "Read", input: { file_path: "AGENTS.md" } },
    ],
  },
});
writeFileSync(join(process.cwd(), "feature.txt"), "implemented\n");
if (mode === "protected") {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(process.cwd(), ".github"), { recursive: true });
  appendFileSync(join(process.cwd(), ".github", "ci.yml"), "# weakened\n");
}
out({
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "Bash", input: { command: "pnpm validate" } }] },
});
out({
  type: "result",
  subtype: "success",
  is_error: false,
  result:
    "All done.\nTITLE: feat(core): add feature file (T1-7)\nSUMMARY: Added feature.txt. Verified by test X.",
  num_turns: 4,
  duration_ms: 1234,
  total_cost_usd: 0.42,
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 10,
    cache_creation_input_tokens: 5,
  },
});
