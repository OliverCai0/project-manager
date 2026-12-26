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

## Owner alerts (PM-55)

Phone notifications when something needs you: a runner offline (no heartbeat for 10 min), a runner
online but idle for an hour while work is ready, an issue blocked, an active issue labeled
`needs-owner`, a failed post-merge production smoke check, or (quietly) an empty work queue for 2h+.
If production itself is unreachable, the workflow notifies directly (once per outage). One notification when a condition starts and one when it clears; history at `/alerts`.

Setup (secrets never go in this repo):

1. Install the [ntfy](https://ntfy.sh) app on your phone and subscribe to a long random topic name
   (e.g. `pm-` + 24 random characters). The topic name is the secret.
2. In Vercel → project → Environment Variables (Production), set `NTFY_TOPIC_URL=https://ntfy.sh/<topic>`
   and redeploy.
3. Create a token whose only scope is `alerts` (it can't read or change anything else):
   `DATABASE_URL=<prod> pnpm --filter @pm/db token:create --name alerts --principal service:alerts --scopes alerts`
4. Store it as the GitHub Actions secret `PM_ALERTS_TOKEN` (`gh secret set PM_ALERTS_TOKEN`).
   The `Owner alerts` workflow then calls `POST /api/v1/alerts/check` every ~10 minutes. Also set
   the Actions secret `NTFY_TOPIC_URL` (same value as in Vercel) for the production-unreachable fallback.
5. Test: Actions → Owner alerts → Run workflow, or press **Run check now** on `/alerts`.

**Daily digest (PM-63):** the first check after 8:00 (`PM_DIGEST_HOUR`, timezone `PM_DIGEST_TZ`,
default `America/New_York`) sends one quiet notification summarizing the last 24h — shipped, open
PRs (and which need your review), blocked, needs-owner, queue depth, incidents — linking to `/digest`.
