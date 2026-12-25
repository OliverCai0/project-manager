# ADR 0002 — Local model (Ollama) for in-app chat and small tasks

- Status: accepted
- Date: 2026-12-25

## Context

PM-40: the owner wants an open-source model hosted on the Mac evaluated and used for in-app chat
before anything metered. The Mac has 24 GB RAM but typically only ~4–8 GB free (Docker VM reserves
8 GB, swap is often 12+ GB already in use), and a coding run (`claude -p` in a worktree) can itself
push the machine into swap (PM-31). `gpt-oss:20b` (13 GB) was already pulled but is too big for this
machine's free memory; `llava` is vision-only and not useful for a text task. Ollama 0.30.11 was
already installed and serving on `localhost:11434`.

## Evaluation

`apps/runner/src/llm/eval-models.ts` runs each candidate against 6 recorded chat→issue-draft
examples (`eval-examples.ts`) using Ollama's structured-output `format` with the `IssueDraftSchema`
JSON schema (`issue-draft.ts`), and scores:

- **schema-valid rate** — response parses as JSON, validates against `IssueDraftSchema`, and
  flattens cleanly into `CreateIssueInput` (`@pm/shared`)
- **rubric match** — title mentions an expected keyword and acceptance criteria are both
  sufficient in count and "verifiable" (not a vague one-liner — `looksVerifiable`)
- **latency** — wall-clock per `/api/chat` call
- **peak resident memory** — read back from `/api/ps` after each candidate's run

Run against the real local Ollama server on 2026-12-25 (`PM_OLLAMA_URL=http://localhost:11434 npx
tsx apps/runner/src/llm/eval-models.ts`), both already-pulled candidates at 3–4B parameters,
quantized:

| Model                  | Schema-valid rate | Rubric match | Avg latency | Peak resident |
| ---------------------- | ----------------- | ------------ | ----------- | ------------- |
| `llama3.2:3b` (Q4_K_M) | 6/6 (100%)        | 6/6 (100%)   | 5.9 s       | 2.37 GB       |
| `qwen3:4b` (Q4_K_M)    | 6/6 (100%)        | 6/6 (100%)   | 106.5 s     | 2.95 GB       |

Both candidates produced a valid, on-topic draft for every example — this task (chat → structured
issue draft) is well within reach of a 3–4B model. The difference is cost: `qwen3:4b` is a
"thinking" model (per `ollama list`'s `capabilities`) and spends most of its latency on hidden
reasoning tokens before the final JSON, making it ~18x slower than `llama3.2:3b` for identical
output quality on this task, while also resident ~0.6 GB heavier. Raw results:
`apps/runner/eval-results.json` (not committed — regenerate with the command above).

## Decision

Use **`llama3.2:3b`** (already pulled via `ollama pull llama3.2:3b`) as the local model for chat →
issue-draft and other small tasks. Equal quality at a fraction of the latency and memory makes it
strictly better than `qwen3:4b` for this use case; `gpt-oss:20b` and `llava` stay installed but
unused for this purpose (too large / vision-only, respectively).

Runner integration (`apps/runner/src/llm/`):

- `ollama-client.ts` — thin wrapper over `/api/chat` (structured `format`, short `keep_alive`) and
  `/api/ps`; `local.ts`'s `draftIssueLocally` sets `keep_alive: "2m"` so the model unloads itself
  shortly after the runner goes idle, and explicitly unloads (`keep_alive: 0`) right after a
  successful or exhausted draft so it never lingers into a coding run.
- **Memory guard** (`memoryGuardProblem`): refuses to load when available memory (read from
  `vm_stat` via `apps/runner/src/resources.ts`) is below `modelSizeGb + headroomGb` (2.5 + 2 = 4.5
  GB by default — `modelSizeGb` set from this eval's measured 2.37 GB resident, rounded up), or
  while any coding run is active process-wide (`active-run-tracker.ts`, wired into
  `supervisor.ts` around every run).
- **Fallback** (`claude-fallback.ts`): one-shot `claude -p` with no tools on the owner's
  subscription — no cloud spend — used when the local model is unavailable (connection failure),
  blocked by the memory guard, or produces invalid/schema-failing output twice (`maxAttempts: 2`).

All of the above is unit-tested against a fake Ollama server (`fake-ollama.ts`):
`ollama-client.test.ts`, `issue-draft.test.ts`, `local.test.ts`, `claude-fallback.test.ts`,
`active-run-tracker.test.ts`, `eval-models.test.ts`.

## Consequences

- In-app chat / small tasks cost nothing in cloud spend as long as the memory guard holds; only
  overflow (guard refusal or repeated invalid output) touches the Claude subscription.
- `modelSizeGb` is a static estimate of one model's resident size; if a future candidate replaces
  `llama3.2:3b`, update it from a fresh `/api/ps` reading rather than guessing.
- The guard checks "is a coding run active" and "is there enough memory" independently of whether
  Ollama already has a model loaded for an unrelated reason — acceptable here since this runner is
  the only process driving Ollama on this Mac.
