# ADR 0002: Local model on the Mac for chat → issue drafting (PM-40)

- **Status:** accepted
- **Date:** 2026-12-15
- **Issue:** PM-40

## Context

Owner priority: host an open-source model on the Mac and use it for in-app chat before anything
metered ("no cloud spend"). Ollama 0.30.11 already serves on `localhost:11434`. The previously
installed `gpt-oss:20b` (13.8 GB) cannot run on this machine — 24 GB RAM shared with the runner,
Docker (8 GB VM) and coding agents leaves only ~4–6 GB available — and `llava` is a vision model.

The first real task for a local model: turn an in-app chat conversation into a structured issue
draft (title, description, acceptanceCriteria[], priority, riskLevel, labels[], dependencies[])
that validates against `CreateIssueInput`.

## Method

`pnpm --filter @pm/runner eval:models -- --pull` (script: `apps/runner/src/llm/eval-models.ts`)
runs 6 recorded chat→issue conversations (`apps/runner/src/llm/eval-examples.ts`) against each
candidate via **Ollama structured outputs** (`format` = JSON schema derived from the `IssueDraft`
zod schema), temperature 0.2, one model loaded at a time, unloaded afterwards. Measured per
example:

- **schema-valid**: output parses, satisfies `IssueDraft`, and maps onto a valid
  `CreateIssueInput` (criteria joined to markdown bullets);
- **latency**: wall clock per draft (cold load included in the first example);
- **memory**: peak resident set reported by `ollama ps` while loaded, plus the lowest OS
  available-memory observed;
- **criteria quality**: count + a vagueness heuristic (criteria shorter than 15 chars or generic
  like "works"), backed by a human read of the drafts (below).

Candidates were limited to instruction models ≤ ~5 GB resident. `qwen3:4b` (strongest small
instruct/JSON model in its class) and `llama3.2:3b` (smallest credible alternative) were chosen;
anything larger (7–8B q4 ≈ 4.5–5 GB disk, 6+ GB resident) does not fit the memory budget next to
Docker, and anything smaller (≤1.7B) was ruled out for instruction-following quality.

## Results

<!-- RESULTS -->

## Decision

<!-- DECISION -->

## Runner integration (shipped with this ADR)

`apps/runner/src/llm/local.ts` — `LocalModelClient.draftIssue(chat)`:

1. **Memory guard** (`memoryGuardProblem`, pure + unit-tested): never load while a coding run is
   active (`src/activity.ts` counter, incremented by the runner loop), and never when OS
   available memory < model size + 1.5 GB headroom. A model that is already resident per
   `ollama ps` may be used regardless (it costs nothing new).
2. **Structured output**: `/api/chat` with `format` = the `IssueDraft` JSON schema and
   `keep_alive: "2m"` (`PM_LOCAL_KEEP_ALIVE`), so an idle model unloads itself instead of
   squatting on memory.
3. **Fallback to the claude subscription** (`claude -p`, ANTHROPIC_\* stripped so a metered key
   can never be used): when Ollama is unreachable/erroring, when the guard refuses, or when the
   local model produces invalid output twice (the retry tells the model what failed).

Config: `PM_LOCAL_MODEL` (default `qwen3:4b`), `PM_OLLAMA_URL`, `PM_LOCAL_KEEP_ALIVE`,
`PM_LOCAL_HEADROOM_GB`, `PM_LOCAL_FALLBACK_TIMEOUT_MS`.

## Consequences

- In-app chat drafting runs free and local; the metered path is only an availability fallback —
  and it is the owner's subscription, never an API key.
- gpt-oss:20b stays installed but unused; it can be removed (`ollama rm gpt-oss:20b`) to free
  13.8 GB of disk whenever.
- The eval harness is re-runnable any time a new small model looks promising
  (`--models x,y --pull`); re-run it before switching `PM_LOCAL_MODEL`.
- When PM-33 (docs DB) lands, this doc migrates there with the rest of `docs/product`.
