# Roadmap

Status legend: ✅ done · 🚧 in progress · ⏳ next · 💤 later

## Phase 0 — Foundations ✅

- ✅ Monorepo (pnpm + Turborepo), Biome, TypeScript strict
- ✅ DB schema + migrations: apps, issues, dependencies, comments, activity, api_tokens
- ✅ Hono API v1: apps, issues, comments, dependencies, activity; bearer-token + session auth with scopes
- ✅ Typed SDK; runner stub
- ✅ Next.js shell with GitHub sign-in (owner allowlist) and an issue list
- ✅ Validation harness: Vitest + PGlite (real migrations), Playwright critical suite, migration drift check, gitleaks
- ✅ GitHub Actions CI
- ✅ Vercel project (`project-manager`, Hobby) + Neon (`project-manager-db`, iad1); migrations run in production builds
- ⏳ GitHub OAuth App for owner sign-in (needs owner)
- ⏳ Neon branch-per-preview so previews get their own DB (then set `MIGRATE_ON_PREVIEW=true`)
- ✅ Branch protection on `main`: PR + CI + secret scan required, linear history

## Phase 1 — Task system MVP (dogfood) ⏳

- MCP server (`/api/mcp`) exposing apps/issues/comments/dependencies tools
- UI: issue detail page, create/edit issue, board view (by state), filters, command palette
- Token management UI (create/revoke, last used)
- Seed this project's own backlog into the system; switch agents to working from it
- Acceptance: an agent (Claude Code via MCP) can pick up, update, and complete issues end-to-end

## Phase 2 — Single runner, single agent 💤

- Runner registration, heartbeat, run leases (`runs`, `run_events` tables), global pause
- Worktree per run; Claude Code headless harness; pre-PR validation ladder enforced by runner
- PRs via a GitHub App; results posted as check runs
- Live run timeline in UI

## Phase 3 — Models, usage, cost 💤

- LiteLLM gateway on the Mac; Ollama/MLX local models; second (OpenAI-compatible) harness
- Usage records, cost dashboards, budgets (pause / require approval / downgrade)

## Phase 4 — Autonomous loop 💤

- Agent profiles (director, planner, worker, verifier, gardener), concurrency limits, scheduler with dependency resolution
- Merge queue + auto-revert; approvals inbox; daily digest + notifications
- Trust levels and risk classifier enforced

## Phase 5 — Resources & environments 💤

- Resource grants: STS-based AWS roles, scoped Vercel/GitHub tokens, per-environment rules

## Phase 6 — AWS scale-out 💤

- Runner container on ECS/EC2 Spot, autoscaled by queue depth
