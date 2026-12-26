import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHAT_MCP_ALLOWED_TOOLS, CHAT_MCP_DISALLOWED_TOOLS, chatReplyViaClaudeMcp } from "./chat-claude-mcp";
import type { ChatContext } from "./chat-reply";

const FAKE = fileURLToPath(new URL("../../test/fixtures/fake-claude-chat.mjs", import.meta.url));

const CTX: ChatContext = { appKey: "PM", northStar: null, openIssues: [] };

describe("CHAT_MCP_ALLOWED_TOOLS / CHAT_MCP_DISALLOWED_TOOLS (PM-56)", () => {
  it("allows only mcp__pm__ read tools — no local tools, no MCP write tools", () => {
    expect(CHAT_MCP_ALLOWED_TOOLS.every((t) => t.startsWith("mcp__pm__"))).toBe(true);
    const writeTools = ["mcp__pm__create_issue", "mcp__pm__update_issue", "mcp__pm__add_comment"];
    for (const t of writeTools) expect(CHAT_MCP_ALLOWED_TOOLS).not.toContain(t);
    for (const t of ["Read", "Write", "Edit", "Bash", "Glob", "Grep", "WebFetch"]) {
      expect(CHAT_MCP_ALLOWED_TOOLS).not.toContain(t);
      expect(CHAT_MCP_DISALLOWED_TOOLS).toContain(t);
    }
  });
});

describe("chatReplyViaClaudeMcp (fake claude binary)", () => {
  let workRoot: string;
  let report: string;

  beforeEach(async () => {
    workRoot = await mkdtemp(join(tmpdir(), "pm-chat-mcp-"));
    report = join(workRoot, "report.json");
    process.env.PM_CLAUDE_BIN = FAKE;
    process.env.FAKE_CLAUDE_CHAT_REPORT = report;
    process.env.ANTHROPIC_API_KEY = "sk-should-never-be-used";
  });

  afterEach(() => {
    for (const k of [
      "PM_CLAUDE_BIN",
      "FAKE_CLAUDE_CHAT_REPORT",
      "FAKE_CLAUDE_CHAT_MODE",
      "ANTHROPIC_API_KEY",
    ]) {
      delete process.env[k];
    }
  });

  it("throws immediately with no chat token configured, without spawning claude", async () => {
    await expect(
      chatReplyViaClaudeMcp([{ role: "user", content: "hi" }], CTX, "https://pm.example", "", workRoot),
    ).rejects.toThrow(/token/);
    expect(existsSync(report)).toBe(false);
  });

  it("invokes claude with only PM read tools allowed, an explicit non-PM deny list, and the chat token's own MCP config (0600, cleaned up after)", async () => {
    const reply = await chatReplyViaClaudeMcp(
      [{ role: "user", content: "what's up with PM-12?" }],
      CTX,
      "https://pm.example/",
      "chat-ro-token",
      workRoot,
    );
    expect(reply).toMatchObject({ message: "PM-12 is in review, assigned to agent:worker.", actions: [] });
    // usage from the stream result is threaded through, keyed by model (PM-66); logged, not
    // persisted — chat isn't tied to a `runs` row.
    expect(reply.usage).toMatchObject({ "claude-chat-test": { inputTokens: 10, outputTokens: 5 } });

    const r = JSON.parse(readFileSync(report, "utf8"));
    expect(r.sawAnthropicKey).toBe(false); // subscription only, never a metered key
    expect(r.args).not.toContain("--permission-mode"); // never permitted to edit anything
    expect(r.args).toContain("--strict-mcp-config");

    const allowed = r.args[r.args.indexOf("--allowedTools") + 1].split(",");
    expect(allowed.every((t: string) => t.startsWith("mcp__pm__"))).toBe(true);
    for (const writeTool of ["mcp__pm__update_issue", "mcp__pm__create_issue", "mcp__pm__add_comment"]) {
      expect(allowed).not.toContain(writeTool);
    }
    for (const localTool of ["Read", "Write", "Edit", "Bash", "Glob", "Grep"]) {
      expect(allowed).not.toContain(localTool);
    }

    const disallowed = r.args[r.args.indexOf("--disallowedTools") + 1].split(",");
    expect(disallowed).toEqual(
      expect.arrayContaining(["Read", "Write", "Bash", "Edit", "mcp__pm__update_issue"]),
    );

    expect(r.mcp.mode).toBe("600");
    expect(r.mcp.json.mcpServers.pm.url).toBe("https://pm.example/api/v1/mcp");
    expect(r.mcp.json.mcpServers.pm.headers.Authorization).toBe("Bearer chat-ro-token");
    expect(existsSync(r.mcp.path)).toBe(false); // cleaned up after the call
  });

  it("proposes a structured action when the model includes one", async () => {
    process.env.FAKE_CLAUDE_CHAT_MODE = "actions";
    const reply = await chatReplyViaClaudeMcp(
      [{ role: "user", content: "hi" }],
      CTX,
      "https://pm.example",
      "t",
      workRoot,
    );
    expect(reply.actions).toEqual([{ kind: "reset_attempts", ref: "PM-12" }]);
  });

  it("throws on a claude error so the caller can fall back to the local model", async () => {
    process.env.FAKE_CLAUDE_CHAT_MODE = "error";
    await expect(
      chatReplyViaClaudeMcp([{ role: "user", content: "hi" }], CTX, "https://pm.example", "t", workRoot),
    ).rejects.toThrow(/ran out of turns/);
  });

  it("throws a clear auth error when the CLI isn't logged in", async () => {
    process.env.FAKE_CLAUDE_CHAT_MODE = "logged-out";
    await expect(
      chatReplyViaClaudeMcp([{ role: "user", content: "hi" }], CTX, "https://pm.example", "t", workRoot),
    ).rejects.toThrow(/claude auth error/);
  });

  it("throws when the final message isn't valid JSON for the reply schema", async () => {
    process.env.FAKE_CLAUDE_CHAT_MODE = "bad-json";
    await expect(
      chatReplyViaClaudeMcp([{ role: "user", content: "hi" }], CTX, "https://pm.example", "t", workRoot),
    ).rejects.toThrow();
  });

  it("refuses a metered API key source", async () => {
    process.env.FAKE_CLAUDE_CHAT_MODE = "apikey";
    await expect(
      chatReplyViaClaudeMcp([{ role: "user", content: "hi" }], CTX, "https://pm.example", "t", workRoot),
    ).rejects.toThrow(/refusing to use API key/);
  });
});
