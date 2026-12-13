# Project Manager

A Linear/Jira-style project management system built for **autonomous coding agents**: an agent-first API (REST, MCP soon), a web UI to watch progress, and (soon) runners that execute agents on this Mac or on AWS, with model routing between Claude and local open-source models, plus cost tracking.

This project manages its own development (dogfooding).

- Product docs: [`docs/product`](docs/product) — [vision](docs/product/vision.md), [roadmap](docs/product/roadmap.md), [decisions](docs/product/decisions)
- Agent/contributor rules: [`AGENTS.md`](AGENTS.md)

## Stack

Next.js (Vercel) · Hono API at `/api/v1` · Postgres (Neon) + Drizzle · Auth.js (GitHub, single owner) · hashed API tokens for agents · Vitest + PGlite · Playwright · Biome · pnpm + Turborepo

## Quick start

```bash
pnpm install
cp .env.example apps/web/.env.local   # fill in values (never commit)
DATABASE_URL=... pnpm db:migrate
pnpm dev
```

## MCP

Agents can connect over MCP (Streamable HTTP) at `/api/v1/mcp` with `Authorization: Bearer pm_...`.
Tools: `whoami`, `list_apps`, `get_app`, `create_app`, `list_issues`, `next_issues`, `get_issue`, `create_issue`, `update_issue`, `add_comment`, `add_dependency`, `remove_dependency`, `get_issue_activity`.

```bash
claude mcp add --transport http project-manager https://project-manager-gamma-ten.vercel.app/api/v1/mcp \
  --header "Authorization: Bearer $PM_API_TOKEN"
```

## API (v1)

All endpoints except `/health` require `Authorization: Bearer pm_...` (or a signed-in browser session).

| Method    | Path                                             |                                                            |
| --------- | ------------------------------------------------ | ---------------------------------------------------------- |
| GET       | `/api/v1/health`                                 | liveness                                                   |
| GET       | `/api/v1/me`                                     | current principal                                          |
| GET/POST  | `/api/v1/apps`                                   | list / create apps                                         |
| GET/PATCH | `/api/v1/apps/:key`                              | get / update app                                           |
| GET/POST  | `/api/v1/apps/:key/issues`                       | list (`?state=todo,in_progress&assignee=&limit=`) / create |
| GET       | `/api/v1/apps/:key/issues/ready`                 | todo + unassigned + all blockers done (`?assignee=`)       |
| GET/PATCH | `/api/v1/issues/:ref`                            | `ref` = `PM-12` or UUID                                    |
| GET/POST  | `/api/v1/issues/:ref/comments`                   |                                                            |
| GET/POST  | `/api/v1/issues/:ref/dependencies`               | body `{ blockedByRef }`; cycles rejected                   |
| DELETE    | `/api/v1/issues/:ref/dependencies/:blockedByRef` |                                                            |
| GET       | `/api/v1/issues/:ref/activity`                   | audit log                                                  |
