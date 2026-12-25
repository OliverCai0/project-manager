import { describe, expect, it } from "vitest";
import { buildFallbackPrompt, draftIssueViaClaude, extractJson } from "./claude-fallback";

const VALID_DRAFT = {
  title: "Fix flaky CI retry",
  description: "Retry the DB connection setup with backoff.",
  acceptanceCriteria: ["Connection retries with backoff", "Retries are logged"],
  priority: 3,
  riskLevel: "low",
  labels: [],
  dependencies: [],
};

describe("claude-fallback", () => {
  it("builds a prompt containing the system instructions and the full transcript", () => {
    const prompt = buildFallbackPrompt([
      { role: "user", content: "Add dark mode" },
      { role: "assistant", content: "Follow OS preference?" },
    ]);
    expect(prompt).toContain("structured software issue draft");
    expect(prompt).toContain("user: Add dark mode");
    expect(prompt).toContain("assistant: Follow OS preference?");
  });

  it("extractJson strips a markdown fence, and passes plain JSON through unchanged", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJson('{"a":1}')).toBe('{"a":1}');
  });

  it("runs `claude -p` with no tools and parses the resulting draft", async () => {
    let capturedArgs: string[] = [];
    const draft = await draftIssueViaClaude([{ role: "user", content: "hi" }], {
      exec: (async (_cmd: string, args: string[]) => {
        capturedArgs = args;
        return { code: 0, stdout: JSON.stringify(VALID_DRAFT), stderr: "", tail: "" };
      }) as never,
    });
    expect(draft).toMatchObject({ title: VALID_DRAFT.title });
    expect(capturedArgs).toContain("-p");
    expect(capturedArgs).toContain("--allowedTools");
  });

  it("throws when the CLI exits non-zero", async () => {
    await expect(
      draftIssueViaClaude([{ role: "user", content: "hi" }], {
        exec: (async () => ({ code: 1, stdout: "", stderr: "boom", tail: "boom" })) as never,
      }),
    ).rejects.toThrow(/claude -p fallback failed/);
  });

  it("throws when the output doesn't match the draft schema", async () => {
    await expect(
      draftIssueViaClaude([{ role: "user", content: "hi" }], {
        exec: (async () => ({ code: 0, stdout: "{}", stderr: "", tail: "" })) as never,
      }),
    ).rejects.toThrow();
  });
});
