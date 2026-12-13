# AGENTS.md — rules for any agent working in this repo

This repo is the **Project Manager**: a Linear/Jira-like task system with an agent-first API, used to orchestrate autonomous coding agents. It is also the first App managed by itself (dogfooding).

## Non-negotiables

1. **This repository is PUBLIC. Never commit secrets.** No tokens, API keys, connection strings, `.env` files, private keys, or customer data. Secrets live only in Vercel env vars or local gitignored `.env*` files. A gitleaks pre-commit hook and CI job enforce this.
2. **Never push to `main`.** Work on a branch, open a PR. Merges happen after checks pass (and, at trust level L0, after human approval).
3. **Run the validation ladder before opening a PR:** `pnpm validate` (lint → typecheck → test → build). For UI/API-route changes also `pnpm test:critical`.
4. **Protected paths — do not modify without explicit human approval in the issue:**
   - `tests/critical/**` (critical path suite — never weaken a test to make it pass)
   - `.github/**` (CI and repo config)
   - `packages/db/migrations/**` — only add new migrations via `pnpm db:generate`; never edit or delete existing ones
   - `biome.json`, `playwright.config.ts`, `turbo.json`, `.githooks/**`, `AGENTS.md`
5. **Schema changes** = edit `packages/db/src/schema.ts` → `pnpm db:generate --name <change>` → commit the generated SQL. Migrations must be backward compatible with the previous deploy (add columns nullable / with defaults; no destructive changes in the same PR as code that stops using them).
6. Every issue you work on should have **acceptance criteria**; name the test(s) that prove each one in your PR description.

## Repo map

| Path              | What                                                                  |
| ----------------- | --------------------------------------------------------------------- |
| `apps/web`        | Next.js UI + hosts the API at `/api/v1/*` (Vercel)                    |
| `apps/runner`     | Agent runner daemon (Phase 2; stub)                                   |
| `packages/api`    | Hono app: routes, auth, services. Runtime-agnostic.                   |
| `packages/db`     | Drizzle schema, migrations, Neon client, PGlite test helper           |
| `packages/shared` | Zod schemas + enums shared by API, SDK, UI                            |
| `packages/sdk`    | Typed API client for agents/runners                                   |
| `tests/critical`  | Playwright critical-path suite (protected)                            |
| `docs/product`    | Vision, roadmap, decisions (ADRs) — source of truth for what to build |

## Conventions

- TypeScript everywhere, ESM, strict. Formatting/linting: Biome (`pnpm format`).
- Validate all external input with zod schemas from `@pm/shared`.
- Every mutation writes an `activity` row with the acting principal (`user:<login>`, `agent:<name>`, `runner:<host>`).
- API errors: `{ error: { code, message, details? } }` via `ApiError`.
- Tests: Vitest; DB tests use `createTestDb()` from `@pm/db/testing` (in-memory PGlite with real migrations). Prefer testing through the HTTP layer (`api.request(...)`).
- Keep PRs small and single-purpose.

## Commands

```bash
pnpm install
pnpm dev                 # Next.js on :3000 (needs apps/web/.env.local, see .env.example)
pnpm validate            # lint + typecheck + test + build
pnpm test:critical       # Playwright critical suite (after build)
pnpm db:generate --name x
DATABASE_URL=... pnpm db:migrate
DATABASE_URL=... pnpm token:create --name my-agent --principal agent:my-agent --scopes read,write
```
