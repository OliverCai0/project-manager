/**
 * PM-40 model-choice eval: runs each candidate model against the recorded chat→issue-draft
 * examples, scores schema validity + a light quality rubric, and reports latency and peak
 * resident memory (read back from `/api/ps`). Not part of the test suite — a one-off script
 * whose output was copied into docs/product/decisions/0002-local-model-for-chat.md.
 *
 * Usage: PM_OLLAMA_URL=http://localhost:11434 npx tsx src/llm/eval-models.ts
 */
import { EVAL_EXAMPLES } from "./eval-examples";
import {
  ISSUE_DRAFT_JSON_SCHEMA,
  ISSUE_DRAFT_SYSTEM_PROMPT,
  IssueDraftSchema,
  toCreateIssueInput,
} from "./issue-draft";
import { chatStructured, listLoadedModels, type OllamaClientConfig, unloadModel } from "./ollama-client";

export interface Candidate {
  model: string;
  /** Advertised on-disk size from `ollama list`, GB — informs the memory-guard threshold. */
  diskSizeGb: number;
}

export const CANDIDATES: Candidate[] = [
  { model: "llama3.2:3b", diskSizeGb: 1.9 },
  { model: "qwen3:4b", diskSizeGb: 2.3 },
];

export interface ExampleResult {
  example: string;
  schemaValid: boolean;
  createIssueInputValid: boolean;
  meetsRubric: boolean;
  latencyMs: number;
  error?: string;
}

export interface CandidateReport {
  model: string;
  results: ExampleResult[];
  schemaValidRate: number;
  avgLatencyMs: number;
  peakResidentGb: number | null;
}

/** A criterion reads as "verifiable" if it states a concrete, checkable condition rather than a vague goal. */
export function looksVerifiable(criterion: string): boolean {
  if (criterion.trim().length < 12) return false;
  const vague = /^(it should work|works well|is good|improve|better|nice to have)\b/i;
  return !vague.test(criterion.trim());
}

async function runExample(
  config: OllamaClientConfig,
  model: string,
  example: (typeof EVAL_EXAMPLES)[number],
): Promise<ExampleResult> {
  try {
    const { content, durationMs } = await chatStructured(
      config,
      model,
      [{ role: "system", content: ISSUE_DRAFT_SYSTEM_PROMPT }, ...example.conversation],
      ISSUE_DRAFT_JSON_SCHEMA,
      "2m",
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      return {
        example: example.name,
        schemaValid: false,
        createIssueInputValid: false,
        meetsRubric: false,
        latencyMs: durationMs,
        error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const draft = IssueDraftSchema.safeParse(parsed);
    if (!draft.success) {
      return {
        example: example.name,
        schemaValid: false,
        createIssueInputValid: false,
        meetsRubric: false,
        latencyMs: durationMs,
        error: draft.error.issues.map((i) => i.message).join("; "),
      };
    }
    let createIssueInputValid = true;
    try {
      toCreateIssueInput(draft.data);
    } catch {
      createIssueInputValid = false;
    }
    const titleLower = draft.data.title.toLowerCase();
    const titleMatches = example.expect.titleKeywordsAny.some((kw) => titleLower.includes(kw.toLowerCase()));
    const verifiableCount = draft.data.acceptanceCriteria.filter(looksVerifiable).length;
    const meetsRubric =
      titleMatches &&
      draft.data.acceptanceCriteria.length >= example.expect.minAcceptanceCriteria &&
      verifiableCount >= example.expect.minAcceptanceCriteria;
    return {
      example: example.name,
      schemaValid: true,
      createIssueInputValid,
      meetsRubric,
      latencyMs: durationMs,
    };
  } catch (err) {
    return {
      example: example.name,
      schemaValid: false,
      createIssueInputValid: false,
      meetsRubric: false,
      latencyMs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function evalCandidate(
  config: OllamaClientConfig,
  candidate: Candidate,
  examples = EVAL_EXAMPLES,
): Promise<CandidateReport> {
  const results: ExampleResult[] = [];
  for (const example of examples) {
    results.push(await runExample(config, candidate.model, example));
  }
  const loaded = await listLoadedModels(config);
  const resident = loaded.find((m) => m.name === candidate.model);
  await unloadModel(config, candidate.model).catch(() => {});
  const validCount = results.filter((r) => r.schemaValid && r.createIssueInputValid).length;
  return {
    model: candidate.model,
    results,
    schemaValidRate: validCount / results.length,
    avgLatencyMs: results.reduce((sum, r) => sum + r.latencyMs, 0) / results.length,
    peakResidentGb: resident ? resident.sizeBytes / 1024 ** 3 : null,
  };
}

async function main() {
  const config: OllamaClientConfig = { baseUrl: process.env.PM_OLLAMA_URL ?? "http://localhost:11434" };
  const reports: CandidateReport[] = [];
  for (const candidate of CANDIDATES) {
    reports.push(await evalCandidate(config, candidate));
  }
  console.log(JSON.stringify(reports, null, 2));
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
