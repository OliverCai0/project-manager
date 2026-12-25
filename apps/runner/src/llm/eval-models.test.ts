import { describe, expect, it } from "vitest";
import { EVAL_EXAMPLES } from "./eval-examples";
import { evalCandidate, looksVerifiable } from "./eval-models";
import { createFakeOllama } from "./fake-ollama";

function validDraftFor(exampleIndex: number) {
  const example = EVAL_EXAMPLES[exampleIndex];
  return {
    title: `Fix ${example?.expect.titleKeywordsAny[0] ?? "thing"}`,
    description: "A description long enough to pass validation.",
    acceptanceCriteria: [
      "The connection retries with exponential backoff",
      "Retries are logged with a counter",
    ],
    priority: 3,
    riskLevel: "low",
    labels: [],
    dependencies: [],
  };
}

describe("looksVerifiable", () => {
  it("rejects short or generically vague criteria", () => {
    expect(looksVerifiable("works well")).toBe(false);
    expect(looksVerifiable("ok")).toBe(false);
  });

  it("accepts a concrete, checkable criterion", () => {
    expect(looksVerifiable("Connection setup retries up to 3 times with backoff and logs each retry")).toBe(
      true,
    );
  });
});

describe("evalCandidate", () => {
  it("scores 100% schema-valid when the model always returns a conforming draft", async () => {
    let idx = 0;
    const fake = createFakeOllama({ chat: () => JSON.stringify(validDraftFor(idx++)) });
    const report = await evalCandidate(
      { baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl },
      { model: "llama3.2:3b", diskSizeGb: 1.9 },
      EVAL_EXAMPLES.slice(0, 2),
    );
    expect(report.schemaValidRate).toBe(1);
    expect(report.results).toHaveLength(2);
    expect(fake.unloadCalls()).toHaveLength(1);
  });

  it("counts invalid JSON as schema-invalid without throwing", async () => {
    const fake = createFakeOllama({ chat: () => "not json" });
    const report = await evalCandidate(
      { baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl },
      { model: "llama3.2:3b", diskSizeGb: 1.9 },
      EVAL_EXAMPLES.slice(0, 2),
    );
    expect(report.schemaValidRate).toBe(0);
    expect(report.results.every((r) => !r.schemaValid)).toBe(true);
  });

  it("reads peak resident memory back from /api/ps", async () => {
    let idx = 0;
    const fake = createFakeOllama({
      chat: () => JSON.stringify(validDraftFor(idx++)),
      loaded: [{ name: "llama3.2:3b", sizeBytes: 2 * 1024 ** 3 }],
    });
    const report = await evalCandidate(
      { baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl },
      { model: "llama3.2:3b", diskSizeGb: 1.9 },
      EVAL_EXAMPLES.slice(0, 1),
    );
    expect(report.peakResidentGb).toBe(2);
  });
});
