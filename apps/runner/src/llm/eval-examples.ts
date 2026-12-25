import type { ChatMessage } from "./ollama-client";

/**
 * Recorded chat→issue-draft examples used by eval-models.ts (PM-40). Each is a short
 * back-and-forth an owner might have in an in-app chat before turning it into an issue.
 * `expect` is a light, scriptable rubric — not a full semantic grader — used to compute the
 * schema-valid rate and a rough quality signal across candidate models.
 */
export interface EvalExample {
  name: string;
  conversation: ChatMessage[];
  expect: {
    /** At least one of these should appear (case-insensitively) in the draft title. */
    titleKeywordsAny: string[];
    minAcceptanceCriteria: number;
  };
}

export const EVAL_EXAMPLES: EvalExample[] = [
  {
    name: "flaky-ci-retry",
    conversation: [
      {
        role: "user",
        content:
          "Our CI test job fails about 1 in 10 runs with 'ECONNRESET' from the Postgres test container, " +
          "then passes on re-run. I want a retry around the test DB connection, not a flaky-test skip.",
      },
      {
        role: "assistant",
        content: "Got it — want the retry scoped to the DB connection setup, or the whole test run?",
      },
      {
        role: "user",
        content:
          "Just the connection setup, with a small backoff. Should also log when it retries so we can see how often it happens.",
      },
    ],
    expect: { titleKeywordsAny: ["retry", "connection", "flaky", "ci"], minAcceptanceCriteria: 2 },
  },
  {
    name: "dark-mode-toggle",
    conversation: [
      { role: "user", content: "Add a dark mode toggle to the web app settings page." },
      { role: "assistant", content: "Should it follow the OS preference by default, or default to light?" },
      {
        role: "user",
        content:
          "Default to OS preference, but let the user override it, and remember the choice across reloads.",
      },
    ],
    expect: { titleKeywordsAny: ["dark mode", "theme"], minAcceptanceCriteria: 2 },
  },
  {
    name: "rate-limit-tokens",
    conversation: [
      {
        role: "user",
        content:
          "Agent tokens have no rate limit right now — a buggy agent could hammer the API. Add a per-token rate limit.",
      },
      { role: "assistant", content: "What's the limit, and what should happen when it's exceeded?" },
      {
        role: "user",
        content:
          "Something like 60 requests/minute per token, return 429 with a Retry-After header when it's hit. This is risky since it changes API behavior for every token.",
      },
    ],
    expect: { titleKeywordsAny: ["rate limit", "429", "throttle"], minAcceptanceCriteria: 2 },
  },
  {
    name: "runner-memory-leak",
    conversation: [
      {
        role: "user",
        content:
          "The runner's resident memory climbs steadily over a multi-hour session even between runs, until we restart it. Looks like a leak.",
      },
      { role: "assistant", content: "Any hunches on where — event buffers, timers, something per-run?" },
      {
        role: "user",
        content:
          "Not sure yet. First step is just adding a periodic memory log so we can correlate growth with run activity, then fix whatever it points to.",
      },
    ],
    expect: { titleKeywordsAny: ["memory", "leak"], minAcceptanceCriteria: 2 },
  },
  {
    name: "pr-merge-notification",
    conversation: [
      {
        role: "user",
        content:
          "I want a Slack message whenever an agent's PR gets auto-merged, so I don't have to check GitHub.",
      },
      { role: "assistant", content: "Should it include the issue ref and a link to the PR?" },
      { role: "user", content: "Yes, and the runner name that merged it. Low risk, just a notification." },
    ],
    expect: { titleKeywordsAny: ["slack", "notification", "merge"], minAcceptanceCriteria: 2 },
  },
  {
    name: "lint-tool-migration",
    conversation: [
      {
        role: "user",
        content:
          "We're on Biome for lint/format already, but a few packages still have stray eslint configs left over from before. Clean those up.",
      },
      {
        role: "assistant",
        content: "Should I also remove eslint from devDependencies, or just stop running it?",
      },
      { role: "user", content: "Remove it entirely — configs, deps, and any CI step referencing it." },
    ],
    expect: { titleKeywordsAny: ["eslint", "lint"], minAcceptanceCriteria: 2 },
  },
];
