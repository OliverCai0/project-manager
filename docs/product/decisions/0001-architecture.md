# ADR 0001 — Core architecture

- Status: accepted
- Date: 2026-12-12

## Context

We need a task system with an agent-first API, a web UI, and orchestration of long-running agents on heterogeneous machines (a MacBook now, AWS later), on a low budget (Vercel Hobby, Neon free tier).

## Decision

1. **Stateless control plane on Vercel.** One Next.js app serves the UI and mounts the Hono API at `/api/v1`. The API lives in `packages/api` and is runtime-agnostic, so it can move to AWS later without a rewrite.
2. **Postgres on Neon** via Drizzle. Neon websocket `Pool` driver in production (supports transactions; later `FOR UPDATE SKIP LOCKED` for run claiming). PGlite in tests so every test exercises the real migrations.
3. **Runners pull work** over outbound HTTPS. No inbound connectivity to the owner's laptop. Scheduling/lease sweeping happens in runners, not Vercel Cron (Hobby limits).
4. **Auth:** Auth.js GitHub sign-in restricted to an allowlist (single owner, full scopes). Agents/runners use hashed bearer tokens with `read`/`write`/`admin` scopes and a principal identity recorded on every write.
5. **Public repo, free hosted CI.** Secrets never enter git (gitleaks in pre-commit + CI). No self-hosted Actions runners on this repo.
6. Single-user: no workspace/tenant table yet; add when multi-user is needed.

## Consequences

- Hobby function duration limits → live streams (SSE) must tolerate reconnects.
- Moving the API off Vercel later = deploy `packages/api` with `@hono/node-server`; UI unchanged.
