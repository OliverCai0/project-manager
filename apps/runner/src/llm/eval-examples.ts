/**
 * Recorded chat→issue examples for the PM-40 model eval. Each is a realistic in-app
 * conversation about this product that should become one issue draft. Kept as code (not JSON)
 * so they are typechecked and easy to extend.
 */
import type { ChatMessage } from "./issue-draft";

export interface ChatExample {
  name: string;
  messages: ChatMessage[];
}

export const CHAT_EXAMPLES: ChatExample[] = [
  {
    name: "dark-mode",
    messages: [
      { role: "user", content: "The UI is blinding at night. Can we get a dark mode?" },
      {
        role: "assistant",
        content:
          "Yes. Simplest is a toggle in the header that switches a `dark` class on <html>, persisted in localStorage, defaulting to the system prefers-color-scheme. Tailwind dark: variants cover the components.",
      },
      {
        role: "user",
        content:
          "Do that. Not urgent, but make sure the issue board and the run timeline are readable — those are the screens I use at night.",
      },
    ],
  },
  {
    name: "api-rate-limit",
    messages: [
      {
        role: "user",
        content:
          "An agent got stuck in a retry loop yesterday and hammered /api/v1 with ~50 requests per second for an hour. We need rate limiting before that takes the app down.",
      },
      {
        role: "assistant",
        content:
          "I'd add a per-token sliding-window limiter in the Hono middleware: say 60 requests/minute per token, 429 with Retry-After when exceeded, and an `activity` row so the owner can see who was throttled. Limits configurable via env.",
      },
      {
        role: "user",
        content:
          "Agreed, treat it as high priority. Touching auth middleware makes it medium risk I'd say. It must return the standard error envelope so SDK retries behave.",
      },
    ],
  },
  {
    name: "flaky-worktree-cleanup",
    messages: [
      {
        role: "user",
        content:
          "The runner leaves orphaned git worktrees under ~/.pm-runner/worktrees when a run crashes. Disk filled up twice this month.",
      },
      {
        role: "assistant",
        content:
          "Two parts: clean the worktree in a finally block even when the executor throws, and on startup sweep worktrees older than 7 days with no active run. Needs a test that simulates a crashed run and asserts the sweep removes it.",
      },
      { role: "user", content: "Yes, both parts please. Medium priority." },
    ],
  },
  {
    name: "issue-search",
    messages: [
      { role: "user", content: "Finding old issues is painful. I want search." },
      {
        role: "assistant",
        content:
          "Scope check: full-text over title, description and comments, filter by state and label, ranked by recency? Postgres tsvector is enough at this size — no new infra.",
      },
      {
        role: "user",
        content:
          "Exactly that, plus the API should expose it as GET /api/v1/issues?q= so agents can use it too. Low risk, normal priority. Label it api and ui.",
      },
    ],
  },
  {
    name: "docs-db-blocked",
    messages: [
      {
        role: "user",
        content:
          "Design docs are scattered across the repo. I want them stored in the product DB with versioning, but I think that's blocked on the docs schema work in PM-33.",
      },
      {
        role: "assistant",
        content:
          "Right — PM-33 adds the documents table and revisions. Once it lands, this issue is: migrate docs/product/*.md into it via a script, keep slugs stable, and serve them at /docs in the UI. Until PM-33 merges this can't start.",
      },
      {
        role: "user",
        content:
          "File it as blocked on PM-33 then. Low priority for now, but don't lose the migration-script detail.",
      },
    ],
  },
  {
    name: "runner-crash-alerts",
    messages: [
      {
        role: "user",
        content:
          "The runner died silently on Saturday and nothing ran for two days. I only noticed when I checked the board. That cannot happen again — this is urgent.",
      },
      {
        role: "assistant",
        content:
          "The API already knows the runner's last heartbeat. I'd add a check: if no heartbeat for 10 minutes, send a push notification (ntfy) to you, and show a red banner in the UI. Also make launchd restart the daemon on crash with KeepAlive.",
      },
      {
        role: "user",
        content:
          "Do all three. Notification config must come from env vars — remember this repo is public, no secrets in git.",
      },
    ],
  },
];
