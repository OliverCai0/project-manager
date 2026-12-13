# Vision

Build a personal software-factory control plane: one place to define products, break work into tasks, and let a configurable fleet of AI agents build those products autonomously throughout the day — while the owner watches progress, approves risky changes, and controls spend.

## Users

- **Owner** (single human): sets product direction, approves risky changes, monitors cost.
- **Agents**: first-class API users with scoped identities (director, planner, worker, verifier, gardener).

## Core capabilities

1. **Task record system** — Apps → issues with states, priority, sub-issues, dependencies, comments, full activity log.
2. **Agent-first interfaces** — everything doable in the UI is doable via REST and MCP with scoped tokens.
3. **Orchestration** — runners (this Mac first, AWS later) claim work with leases, run agents in isolated git worktrees, and stream progress.
4. **Model routing** — Claude for hard work, local open models (Ollama/MLX) for cheap work, via one gateway.
5. **Resource grants** — per-agent, least-privilege access to AWS/Vercel/GitHub with short-lived credentials.
6. **Cost control** — tokens and dollars tracked per run/agent/app/model; budgets that pause work.
7. **Validation first** — nothing reaches `main` or production without passing the validation ladder; critical tests are protected; failed deploys auto-revert.

## Principles

- Stateless control plane; all long-running work happens in runners that connect outbound.
- Every write is attributed to a principal and recorded in the activity log.
- Autonomy is earned: trust levels (L0 propose → L1 auto-merge low-risk → L2 auto-deploy) per app and per code area.
- The repo is public: no secrets in git, ever.

## Non-goals (for now)

- Multi-tenant / team features, SSO, billing.
- Replacing GitHub for code review — PRs remain the unit of change.
