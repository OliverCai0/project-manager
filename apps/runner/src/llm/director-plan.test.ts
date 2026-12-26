import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exec } from "../workspace/exec";
import {
  DIRECTOR_MCP_ALLOWED_TOOLS,
  DIRECTOR_MCP_DISALLOWED_TOOLS,
  planNextIssuesViaClaudeMcp,
} from "./director-plan";

const FAKE = fileURLToPath(new URL("../../test/fixtures/fake-claude-director.mjs", import.meta.url));

/**
 * The fixture isn't checked in with the execute bit (vitest sandboxing can't chmod +x); run it
 * through `node` explicitly instead of relying on the OS to honour its shebang.
 */
const nodeExec: typeof exec = (_cmd, args, opts) => exec(process.execPath, [FAKE, ...args], opts);

const CTX = { appKey: "PM", issues: [], recentRuns: [] };

describe("DIRECTOR_MCP_ALLOWED_TOOLS / DIRECTOR_MCP_DISALLOWED_TOOLS (PM-27)", () => {
  it("allows only mcp__pm__ read tools — no local tools, no MCP write tools", () => {
    expect(DIRECTOR_MCP_ALLOWED_TOOLS.every((t) => t.startsWith("mcp__pm__"))).toBe(true);
    const writeTools = [
      "mcp__pm__create_issue",
      "mcp__pm__update_issue",
      "mcp__pm__add_comment",
      "mcp__pm__add_dependency",
      "mcp__pm__remove_dependency",
    ];
    for (const t of writeTools) expect(DIRECTOR_MCP_ALLOWED_TOOLS).not.toContain(t);
    for (const t of ["Read", "Write", "Edit", "Bash", "Glob", "Grep", "WebFetch"]) {
      expect(DIRECTOR_MCP_ALLOWED_TOOLS).not.toContain(t);
      expect(DIRECTOR_MCP_DISALLOWED_TOOLS).toContain(t);
    }
  });
});

describe("planNextIssuesViaClaudeMcp (fake claude binary)", () => {
  let workRoot: string;
  let report: string;

  beforeEach(async () => {
    workRoot = await mkdtemp(join(tmpdir(), "pm-director-mcp-"));
    report = join(workRoot, "report.json");
    process.env.FAKE_CLAUDE_DIRECTOR_REPORT = report;
    process.env.ANTHROPIC_API_KEY = "sk-should-never-be-used";
  });

  afterEach(() => {
    for (const k of ["FAKE_CLAUDE_DIRECTOR_REPORT", "FAKE_CLAUDE_DIRECTOR_MODE", "ANTHROPIC_API_KEY"]) {
      delete process.env[k];
    }
  });

  it("throws immediately with no director token configured, without spawning claude", async () => {
    await expect(
      planNextIssuesViaClaudeMcp(CTX, 3, "https://pm.example", "", workRoot, { exec: nodeExec }),
    ).rejects.toThrow(/token/);
    expect(existsSync(report)).toBe(false);
  });

  it("invokes claude with only PM read tools allowed, an explicit non-PM/write deny list, and the token's own MCP config (0600, cleaned up after)", async () => {
    const plan = await planNextIssuesViaClaudeMcp(
      CTX,
      3,
      "https://pm.example/",
      "director-ro-token",
      workRoot,
      {
        exec: nodeExec,
      },
    );
    expect(plan).toMatchObject({ newIssues: [], reprioritizations: [] });
    // usage from the stream result is threaded through, keyed by model (PM-66); logged, not
    // persisted — the director isn't tied to a `runs` row.
    expect(plan.usage).toMatchObject({ "claude-director-test": { inputTokens: 10, outputTokens: 5 } });

    const r = JSON.parse(readFileSync(report, "utf8"));
    expect(r.sawAnthropicKey).toBe(false); // subscription only, never a metered key
    expect(r.args).not.toContain("--permission-mode"); // never permitted to edit anything
    expect(r.args).toContain("--strict-mcp-config");

    const allowed = r.args[r.args.indexOf("--allowedTools") + 1].split(",");
    expect(allowed.every((t: string) => t.startsWith("mcp__pm__"))).toBe(true);
    for (const writeTool of ["mcp__pm__create_issue", "mcp__pm__update_issue", "mcp__pm__add_comment"]) {
      expect(allowed).not.toContain(writeTool);
    }
    for (const localTool of ["Read", "Write", "Edit", "Bash", "Glob", "Grep"]) {
      expect(allowed).not.toContain(localTool);
    }

    const disallowed = r.args[r.args.indexOf("--disallowedTools") + 1].split(",");
    expect(disallowed).toEqual(
      expect.arrayContaining(["Read", "Write", "Bash", "Edit", "mcp__pm__create_issue"]),
    );

    expect(r.mcp.mode).toBe("600");
    expect(r.mcp.json.mcpServers.pm.url).toBe("https://pm.example/api/v1/mcp");
    expect(r.mcp.json.mcpServers.pm.headers.Authorization).toBe("Bearer director-ro-token");
    expect(existsSync(r.mcp.path)).toBe(false); // cleaned up after the call
  });

  it("returns proposed new issues and reprioritizations", async () => {
    process.env.FAKE_CLAUDE_DIRECTOR_MODE = "plan";
    const plan = await planNextIssuesViaClaudeMcp(CTX, 3, "https://pm.example", "t", workRoot, {
      exec: nodeExec,
    });
    expect(plan.newIssues).toHaveLength(1);
    expect(plan.newIssues[0]?.title).toBe("Add token management UI");
    expect(plan.reprioritizations).toEqual([{ ref: "PM-12", priority: 1 }]);
  });

  it("throws on a claude error", async () => {
    process.env.FAKE_CLAUDE_DIRECTOR_MODE = "error";
    await expect(
      planNextIssuesViaClaudeMcp(CTX, 3, "https://pm.example", "t", workRoot, { exec: nodeExec }),
    ).rejects.toThrow(/ran out of turns/);
  });

  it("throws a clear auth error when the CLI isn't logged in", async () => {
    process.env.FAKE_CLAUDE_DIRECTOR_MODE = "logged-out";
    await expect(
      planNextIssuesViaClaudeMcp(CTX, 3, "https://pm.example", "t", workRoot, { exec: nodeExec }),
    ).rejects.toThrow(/claude auth error/);
  });

  it("throws when the final message isn't valid JSON for the plan schema", async () => {
    process.env.FAKE_CLAUDE_DIRECTOR_MODE = "bad-json";
    await expect(
      planNextIssuesViaClaudeMcp(CTX, 3, "https://pm.example", "t", workRoot, { exec: nodeExec }),
    ).rejects.toThrow();
  });

  it("refuses a metered API key source", async () => {
    process.env.FAKE_CLAUDE_DIRECTOR_MODE = "apikey";
    await expect(
      planNextIssuesViaClaudeMcp(CTX, 3, "https://pm.example", "t", workRoot, { exec: nodeExec }),
    ).rejects.toThrow(/refusing to use API key/);
  });
});
