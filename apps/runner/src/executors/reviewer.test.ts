import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue, Run } from "@pm/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunContext } from "../types";
import type { ReviewInput } from "../workspace/pipeline";
import {
  buildReviewPrompt,
  claudeReviewStep,
  parseReviewMessage,
  REVIEWER_ALLOWED_TOOLS,
  REVIEWER_DISALLOWED_TOOLS,
} from "./reviewer";

const FAKE = fileURLToPath(new URL("../../test/fixtures/fake-claude.mjs", import.meta.url));
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

interface FakeDoc {
  title: string;
  body: string;
  status: string;
  updatedAt: string;
}

// Mimics the server's listDocuments filtering/ordering (status match, newest-updated first)
// so tests can prove the reviewer asks for and uses only the accepted north star.
function fakeListDocuments(docs: FakeDoc[]) {
  return async (_appKey: string, q: { status?: string; limit?: number }) =>
    docs
      .filter((d) => !q.status || d.status === q.status)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, q.limit ?? docs.length);
}

const issue = {
  ref: "T1-7",
  appKey: "T1",
  title: "Add feature",
  description: "Make the feature",
  acceptanceCriteria: "- file exists\n- covered by a test",
  labels: [],
} as unknown as Issue;

const input: ReviewInput = {
  prUrl: "https://github.com/o/r/pull/7",
  branch: "agent/t1-7-12345678",
  baseRef: "origin/main",
  files: [{ status: "A", path: "feature.txt" }],
  agentSummary: "Added feature.txt. Verified by test X.",
  title: "feat: add feature",
};

describe("parseReviewMessage", () => {
  it("parses an approval with per-criterion verdicts and alignment", () => {
    const p = parseReviewMessage(
      "Looks good.\nVERDICT: APPROVE\nCRITERIA:\n- [pass] file exists: feature.txt added\n- [pass] tested: feature.test.ts asserts it\nALIGNMENT: aligned with north star: improves the product",
    );
    expect(p.verdict).toBe("approve");
    expect(p.criteria).toEqual([
      { verdict: "pass", text: "file exists: feature.txt added" },
      { verdict: "pass", text: "tested: feature.test.ts asserts it" },
    ]);
    expect(p.alignment).toBe("aligned");
    expect(p.feedback).toBeUndefined();
  });

  it("parses request_changes with multiline feedback and mixed verdicts", () => {
    const p = parseReviewMessage(
      "VERDICT: REQUEST_CHANGES\nCRITERIA:\n- [pass] a: ok\n- [fail] b: no test\n- [unclear] c: cannot tell\nALIGNMENT: unclear with north star: need to verify\nFEEDBACK: Add a test for b.\nAlso clarify c.",
    );
    expect(p.verdict).toBe("request_changes");
    expect(p.criteria.map((c) => c.verdict)).toEqual(["pass", "fail", "unclear"]);
    expect(p.alignment).toBe("unclear");
    expect(p.feedback).toBe("Add a test for b.\nAlso clarify c.");
  });

  it("returns a null verdict when the reviewer skipped the format", () => {
    expect(parseReviewMessage("I think it is fine").verdict).toBeNull();
  });

  it("handles missing alignment line", () => {
    const p = parseReviewMessage("VERDICT: APPROVE\nCRITERIA:\n- [pass] criterion 1: ok");
    expect(p.verdict).toBe("approve");
    expect("alignment" in p).toBe(false);
  });
});

describe("review prompt and tool policy", () => {
  it("prompt carries the issue, criteria, diff base, claimed evidence and the output format", () => {
    const p = buildReviewPrompt(issue, input);
    expect(p).toContain("T1-7: Add feature");
    expect(p).toContain("- covered by a test");
    expect(p).toContain("git diff origin/main...HEAD");
    expect(p).toContain("Verified by test X.");
    expect(p).toContain("READ-ONLY");
    expect(p).toContain("VERDICT: APPROVE or REQUEST_CHANGES");
    expect(p).toContain("ALIGNMENT:");
    expect(p).toContain("tests/critical/**");
  });

  it("includes north star when provided", () => {
    const northStar = { title: "Vision", body: "Build the best product." };
    const p = buildReviewPrompt(issue, input, northStar);
    expect(p).toContain("## North star");
    expect(p).toContain("Vision");
    expect(p).toContain("Build the best product.");
  });

  it("omits north star when not provided", () => {
    const p = buildReviewPrompt(issue, input, null);
    expect(p).not.toContain("## North star");
  });

  it("accepts CI / preview statuses as E2E evidence and allows new critical tests (PM-44)", () => {
    const p = buildReviewPrompt(issue, input);
    expect(p).toContain("ADDING a new test file under tests/critical/** is allowed");
    expect(p).toContain('"Preview critical tests" statuses run it before the merge gate');
    expect(p).toContain("Do NOT require a local `pnpm test:critical` run");
  });

  it("the reviewer cannot write, commit, push or run scripts", () => {
    expect(REVIEWER_ALLOWED_TOOLS).not.toContain("Write");
    expect(REVIEWER_ALLOWED_TOOLS).not.toContain("Edit");
    expect(REVIEWER_DISALLOWED_TOOLS).toEqual(
      expect.arrayContaining([
        "Write",
        "Edit",
        "Bash(git commit:*)",
        "Bash(git push:*)",
        "Bash(gh:*)",
        "Bash(pnpm:*)",
        "Bash(curl:*)",
      ]),
    );
  });
});

describe("claudeReviewStep (fake claude binary)", () => {
  let dir: string;
  let report: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pm-review-"));
    report = join(dir, "report.json");
    process.env.PM_CLAUDE_BIN = FAKE;
    process.env.FAKE_CLAUDE_REPORT = report;
    process.env.ANTHROPIC_API_KEY = "sk-should-never-be-used";
  });

  afterEach(() => {
    for (const k of ["PM_CLAUDE_BIN", "FAKE_CLAUDE_REPORT", "FAKE_CLAUDE_MODE", "FAKE_CLAUDE_REVIEW_MODE"])
      delete process.env[k];
    delete process.env.ANTHROPIC_API_KEY;
  });

  function ctx(docs: FakeDoc[] = []) {
    const events: { type: string; message: string }[] = [];
    const c = {
      run: { id: "1234567890abcdef", attempt: 1 } as Run,
      issue,
      config: {} as never,
      api: {
        listDocuments: fakeListDocuments(docs),
        getDocument: async () => ({ body: "", title: "" }) as any,
      } as never,
      signal: new AbortController().signal,
      emit: (e: { type: string; message: string }) => events.push(e),
      setBranch: () => {},
      log: quiet,
    } as unknown as RunContext;
    return { c, events };
  }

  it("approves: parsed verdict, criteria, usage, and a read-only invocation", async () => {
    const { c, events } = ctx();
    const review = await claudeReviewStep(c, dir, input);
    expect(review.verdict).toBe("approve");
    expect(review.criteria[0]).toMatchObject({ verdict: "pass" });
    expect(review.usage).toMatchObject({ "claude-test": { inputTokens: 20, outputTokens: 10 } });
    // reviewer events are visible in the run timeline, prefixed
    expect(events.some((e) => e.message.startsWith("reviewer: "))).toBe(true);
    // invocation was read-only: no edit permission mode, no MCP config, no ANTHROPIC key
    const r = JSON.parse(await readFile(`${report}.review`, "utf8"));
    expect(r.args).not.toContain("--permission-mode");
    expect(r.args).not.toContain("--mcp-config");
    expect(r.args.join(" ")).toContain("--disallowedTools");
    expect(r.sawAnthropicKey).toBe(false);
  });

  it("reviewer prompt uses only the accepted north star, ignoring a newer draft (PM-48)", async () => {
    const { c } = ctx([
      { title: "Draft NS", body: "DRAFT_MARKER", status: "draft", updatedAt: "2026-01-03T00:00:00Z" },
      {
        title: "Older accepted NS",
        body: "OLD_ACCEPTED_MARKER",
        status: "accepted",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        title: "Newer accepted NS",
        body: "NEW_ACCEPTED_MARKER",
        status: "accepted",
        updatedAt: "2026-01-02T00:00:00Z",
      },
    ]);
    const review = await claudeReviewStep(c, dir, input);
    expect(review.verdict).toBe("approve");
    const r = JSON.parse(await readFile(`${report}.review`, "utf8"));
    const prompt = r.args[r.args.indexOf("-p") + 1] as string;
    expect(prompt).toContain("NEW_ACCEPTED_MARKER");
    expect(prompt).not.toContain("DRAFT_MARKER");
    expect(prompt).not.toContain("OLD_ACCEPTED_MARKER");
  });

  it("requests changes with actionable feedback", async () => {
    process.env.FAKE_CLAUDE_REVIEW_MODE = "request";
    const review = await claudeReviewStep(ctx().c, dir, input);
    expect(review.verdict).toBe("request_changes");
    expect(review.feedback).toContain("Add a test that asserts feature.txt exists");
    expect(review.criteria[0]).toMatchObject({ verdict: "fail" });
  });

  it("reviewer failures are reported as an error verdict (never approval)", async () => {
    process.env.FAKE_CLAUDE_REVIEW_MODE = "error";
    const review = await claudeReviewStep(ctx().c, dir, input);
    expect(review.verdict).toBe("error");
    expect(review.error).toContain("reviewer error");
  });

  it("refuses to review on a metered API key", async () => {
    process.env.FAKE_CLAUDE_MODE = "apikey";
    const review = await claudeReviewStep(ctx().c, dir, input);
    expect(review.verdict).toBe("error");
    expect(review.error).toContain("API key source");
  });
});
