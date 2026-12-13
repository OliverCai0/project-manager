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

## API (v1)

All endpoints except `/health` require `Authorization: Bearer pm_...` (or a signed-in browser session).

| Method    | Path                                             |                                                            |
| --------- | ------------------------------------------------ | ---------------------------------------------------------- |
| GET       | `/api/v1/health`                                 | liveness                                                   |
| GET       | `/api/v1/me`                                     | current principal                                          |
| GET/POST  | `/api/v1/apps`                                   | list / create apps                                         |
| GET/PATCH | `/api/v1/apps/:key`                              | get / update app                                           |
| GET/POST  | `/api/v1/apps/:key/issues`                       | list (`?state=todo,in_progress&assignee=&limit=`) / create |
| GET/PATCH | `/api/v1/issues/:ref`                            | `ref` = `PM-12` or UUID                                    |
| GET/POST  | `/api/v1/issues/:ref/comments`                   |                                                            |
| GET/POST  | `/api/v1/issues/:ref/dependencies`               | body `{ blockedByRef }`; cycles rejected                   |
| DELETE    | `/api/v1/issues/:ref/dependencies/:blockedByRef` |                                                            |
| GET       | `/api/v1/issues/:ref/activity`                   | audit log                                                  |
