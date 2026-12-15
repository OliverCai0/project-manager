/**
 * PM-40 model eval: run the recorded chat→issue examples against candidate local models via
 * Ollama structured outputs and measure schema-valid rate, latency, and resident memory.
 * Results feed docs/product/decisions/0002-local-model-for-chat.md.
 *
 * Usage:
 *   pnpm --filter @pm/runner eval:models            # evaluate installed candidates
 *   pnpm --filter @pm/runner eval:models -- --pull  # pull missing candidates first
 *     [--models qwen3:4b,llama3.2:3b] [--out results.json] [--base-url http://localhost:11434]
 *
 * Models are evaluated strictly one at a time and unloaded afterwards; a model is skipped when
 * available memory < its size + headroom (same rule as the runtime guard in local.ts).
 */
import { writeFileSync } from "node:fs";
import { availableMemoryBytes } from "../resources";
import { CHAT_EXAMPLES } from "./eval-examples";
import {
  buildDraftMessages,
  draftToCreateIssueInput,
  ISSUE_DRAFT_JSON_SCHEMA,
  parseDraft,
} from "./issue-draft";
import { DEFAULT_HEADROOM_GB } from "./local";
import { OllamaClient, sameModel } from "./ollama";

const GB = 1024 ** 3;
const DEFAULT_CANDIDATES = ["qwen3:4b", "llama3.2:3b"];

interface ExampleResult {
  example: string;
  latencyMs: number;
  valid: boolean;
  /** Validation / transport error when invalid. */
  error?: string;
  criteriaCount: number;
  /** Criteria that look unverifiable (too short / generic) — for the human quality pass. */
  vagueCriteria: string[];
  draft?: unknown;
}

interface ModelResult {
  model: string;
  diskSizeGb: number;
  /** Peak resident set reported by `ollama ps` during the eval. */
  peakResidentGb: number;
  /** Lowest OS available memory observed while the model was loaded. */
  minAvailableGb: number;
  validRate: string;
  medianLatencyMs: number;
  skipped?: string;
  examples: ExampleResult[];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const VAGUE = /^(works|correct|good|fast|clean|done|it works.*)$/i;
function vagueCriteria(criteria: string[]): string[] {
  return criteria.filter((c) => c.trim().length < 15 || VAGUE.test(c.trim()));
}

function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

async function evalModel(ollama: OllamaClient, model: string, pull: boolean): Promise<ModelResult> {
  const result: ModelResult = {
    model,
    diskSizeGb: 0,
    peakResidentGb: 0,
    minAvailableGb: Number.POSITIVE_INFINITY,
    validRate: "0/0",
    medianLatencyMs: 0,
    examples: [],
  };

  let installed = await ollama.installed();
  if (!installed.some((m) => sameModel(m.name, model))) {
    if (!pull) {
      result.skipped = "not installed (re-run with --pull)";
      return result;
    }
    console.log(`pulling ${model}…`);
    await ollama.pull(model, (s) => process.stdout.write(`\r  ${s}        `));
    process.stdout.write("\n");
    installed = await ollama.installed();
  }
  const size = installed.find((m) => sameModel(m.name, model))?.sizeBytes ?? 0;
  result.diskSizeGb = size / GB;

  const available = await availableMemoryBytes();
  if (available < size + DEFAULT_HEADROOM_GB * GB) {
    result.skipped = `only ${(available / GB).toFixed(1)} GB available; needs ~${((size + DEFAULT_HEADROOM_GB * GB) / GB).toFixed(1)} GB`;
    return result;
  }

  for (const example of CHAT_EXAMPLES) {
    const started = Date.now();
    const r: ExampleResult = {
      example: example.name,
      latencyMs: 0,
      valid: false,
      criteriaCount: 0,
      vagueCriteria: [],
    };
    try {
      const res = await ollama.chat({
        model,
        messages: buildDraftMessages(example.messages),
        format: ISSUE_DRAFT_JSON_SCHEMA,
        keepAlive: "5m",
        timeoutMs: 300_000,
        options: { temperature: 0.2 },
      });
      r.latencyMs = Date.now() - started;
      const parsed = parseDraft(res.content);
      if (parsed.ok) {
        draftToCreateIssueInput(parsed.draft); // throws if it can't become a valid API input
        r.valid = true;
        r.criteriaCount = parsed.draft.acceptanceCriteria.length;
        r.vagueCriteria = vagueCriteria(parsed.draft.acceptanceCriteria);
        r.draft = parsed.draft;
      } else {
        r.error = parsed.error;
        r.draft = res.content.slice(0, 2000);
      }
    } catch (err) {
      r.latencyMs = Date.now() - started;
      r.error = err instanceof Error ? err.message : String(err);
    }
    result.examples.push(r);
    console.log(
      `  ${model} · ${example.name}: ${r.valid ? "valid" : `INVALID (${r.error})`} in ${(r.latencyMs / 1000).toFixed(1)}s`,
    );

    const loadedNow = (await ollama.loaded().catch(() => []))
      .filter((m) => sameModel(m.name, model))
      .reduce((max, m) => Math.max(max, m.sizeBytes), 0);
    result.peakResidentGb = Math.max(result.peakResidentGb, loadedNow / GB);
    result.minAvailableGb = Math.min(result.minAvailableGb, (await availableMemoryBytes()) / GB);
  }

  const valid = result.examples.filter((e) => e.valid);
  result.validRate = `${valid.length}/${result.examples.length}`;
  result.medianLatencyMs = median(result.examples.map((e) => e.latencyMs));
  await ollama.unload(model).catch(() => {});
  return result;
}

async function main() {
  const ollama = new OllamaClient(arg("base-url"));
  const models = (arg("models") ?? DEFAULT_CANDIDATES.join(",")).split(",").filter(Boolean);
  const pull = process.argv.includes("--pull");

  console.log(`evaluating ${models.join(", ")} on ${CHAT_EXAMPLES.length} recorded examples\n`);
  const results: ModelResult[] = [];
  for (const model of models) results.push(await evalModel(ollama, model, pull));

  console.log("\n| model | disk | peak resident | schema-valid | median latency | vague criteria |");
  console.log("| --- | --- | --- | --- | --- | --- |");
  for (const r of results) {
    if (r.skipped) {
      console.log(
        `| ${r.model} | ${r.diskSizeGb ? `${r.diskSizeGb.toFixed(1)} GB` : "—"} | — | skipped: ${r.skipped} | — | — |`,
      );
      continue;
    }
    const vague = r.examples.reduce((n, e) => n + e.vagueCriteria.length, 0);
    console.log(
      `| ${r.model} | ${r.diskSizeGb.toFixed(1)} GB | ${r.peakResidentGb.toFixed(1)} GB | ${r.validRate} | ${(r.medianLatencyMs / 1000).toFixed(1)}s | ${vague} |`,
    );
  }

  const out = arg("out");
  if (out) {
    writeFileSync(out, JSON.stringify({ evaluatedAt: new Date().toISOString(), results }, null, 2));
    console.log(`\nfull results written to ${out}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
