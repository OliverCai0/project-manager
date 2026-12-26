import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export interface RunnerConfig {
  apiUrl: string;
  /** Runner token (principal runner:<name>). Never logged. */
  token: string;
  /** Token the agent uses for the PM MCP server (principal agent:<name>). Optional. Never logged. */
  agentToken: string;
  name: string;
  hostname: string;
  /** App keys this runner serves, e.g. ["PM"]. */
  appKeys: string[];
  /** Agent principal recorded as the issue assignee, e.g. "agent:worker". */
  agent: string;
  /** Map of app key → local git checkout used as the worktree source. */
  repos: Record<string, string>;
  /** Root directory for per-run worktrees. */
  workRoot: string;
  maxConcurrent: number;
  /** Don't claim new work when the OS reports less available memory than this (GB). 0 disables. */
  minAvailableGb: number;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  /** Executor to use: "noop" (smoke test) or "claude" (PM-15). */
  executor: string;
  /**
   * Auto-merge reviewer-approved PRs that pass the PM-25 risk gate (low-risk diff + green
   * checks). Off by default; reviewer approval is always required.
   */
  autoMerge: boolean;
  /** Don't claim new work while this many (or more) agent PRs are open (PM-45). 0 disables. */
  maxOpenPrs: number;
  /** How often to sweep stale Vercel preview deployments (PM-45). 0 disables the sweep. */
  previewSweepIntervalMs: number;
  /**
   * How often the PR keeper (PM-62) revisits open agent PRs to update stale branches, resolve
   * conflicts and auto-merge eligible ones between coding runs. 0 disables it.
   */
  prKeeperIntervalMs: number;
  /** Vercel project whose previews are swept. Empty disables the sweep. */
  vercelProject: string;
  /** Vercel team id/slug, if the project lives in a team scope. */
  vercelTeam: string;
  /** How often to check origin for runner changes while idle (PM-43). 0 disables self-update. */
  selfUpdateIntervalMs: number;
  version: string;
  /** Answer chat threads with the local model (PM-42). Off disables the chat poll loop. */
  chatEnabled: boolean;
  /** Ollama base URL for chat drafting (PM-40). */
  ollamaUrl: string;
  /** Chat poll cadence while a thread is UI-active (PM-42). */
  chatPollActiveMs: number;
  /** Chat poll cadence otherwise. */
  chatPollIdleMs: number;
  /**
   * Read-only token for the chat assistant's PM MCP connection (PM-56; principal e.g.
   * `agent:chat`, scopes=["read"] only). Without it, chat falls straight to the local model.
   */
  chatMcpToken: string;
  /** How often the director/planner tick runs (PM-27). 0 disables it. */
  directorIntervalMs: number;
  /** Never create more than this many new issues in a single director run (PM-27). */
  directorMaxNewIssuesPerRun: number;
  /** Explicit MVP epic ref the daily digest is posted to; empty falls back to the open issue
   * labeled "epic". */
  directorEpicRef: string;
  /**
   * Cloud runner mode (PM-60). When on, the daemon materializes its secrets from SSM into 0600
   * token files at boot (never baked into the image), sets up the dedicated GitHub push identity,
   * and powers the machine off after `idleShutdownMinutes` of inactivity. Off on the owner's Mac.
   */
  cloudMode: boolean;
  /** Power the box off after this many idle minutes in cloud mode (PM-60). 0 disables. */
  idleShutdownMinutes: number;
  /**
   * SSM parameter names whose decrypted values are written to 0600 token files at boot (PM-60).
   * An empty name skips that secret (the owner provisions each parameter when the AMI is built).
   */
  ssmParams: {
    runnerToken: string;
    claudeOauth: string;
    agentToken: string;
    chatMcpToken: string;
    /** Fine-grained token / GitHub App installation token for the dedicated push identity (PM-16). */
    gitPushToken: string;
  };
  /**
   * Login of the dedicated, limited GitHub identity that pushes PRs (PM-16), e.g.
   * "pm-agent-bot". Configurable now; the owner creates the identity and its token later. Empty
   * falls back to the owner's own `gh` login.
   */
  githubIdentity: string;
}

/** The 0600-protected directory under the runner's home where all secret files live (PM-60). */
export const configDir = (home: string = homedir()): string => join(home, ".config", "project-manager");

const CONFIG_DIR = configDir();

function readSecretFile(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Config comes from env vars (set them in the launchd plist or your shell):
 *   PM_API_URL, PM_RUNNER_TOKEN or PM_RUNNER_TOKEN_FILE (default ~/.config/project-manager/runner.token),
 *   PM_RUNNER_NAME, PM_APP_KEYS (comma list), PM_REPOS ("PM=/path/to/repo,OTHER=/path"),
 *   PM_WORK_ROOT, PM_MAX_CONCURRENT, PM_POLL_INTERVAL_MS, PM_AGENT, PM_EXECUTOR, PM_AUTO_MERGE,
 *   PM_MAX_OPEN_PRS, PM_PREVIEW_SWEEP_INTERVAL_MS, PM_VERCEL_PROJECT, PM_VERCEL_TEAM,
 *   PM_SELF_UPDATE_INTERVAL_MS, PM_PR_KEEPER_INTERVAL_MS,
 *   PM_CHAT_ENABLED, PM_OLLAMA_URL, PM_CHAT_POLL_ACTIVE_MS, PM_CHAT_POLL_IDLE_MS,
 *   PM_CHAT_MCP_TOKEN or PM_CHAT_MCP_TOKEN_FILE (default ~/.config/project-manager/chat-mcp.token),
 *   PM_DIRECTOR_INTERVAL_MS, PM_DIRECTOR_MAX_NEW_ISSUES, PM_DIRECTOR_EPIC_REF,
 *   PM_CLOUD_MODE, PM_IDLE_SHUTDOWN_MINUTES, PM_GITHUB_IDENTITY,
 *   PM_SSM_{RUNNER_TOKEN,CLAUDE_OAUTH,AGENT_TOKEN,CHAT_MCP_TOKEN,GIT_PUSH_TOKEN}_PARAM (PM-60)
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const tokenFile = env.PM_RUNNER_TOKEN_FILE ?? join(CONFIG_DIR, "runner.token");
  const token = env.PM_RUNNER_TOKEN ?? readSecretFile(tokenFile);
  const repos: Record<string, string> = {};
  for (const pair of (env.PM_REPOS ?? "").split(",").filter(Boolean)) {
    const [k, v] = pair.split("=");
    if (k && v) repos[k.trim()] = v.trim();
  }
  const agentToken =
    env.PM_AGENT_TOKEN ?? readSecretFile(env.PM_AGENT_TOKEN_FILE ?? join(CONFIG_DIR, "agent-worker.token"));
  const chatMcpToken =
    env.PM_CHAT_MCP_TOKEN ?? readSecretFile(env.PM_CHAT_MCP_TOKEN_FILE ?? join(CONFIG_DIR, "chat-mcp.token"));
  const cfg: RunnerConfig = {
    apiUrl: env.PM_API_URL ?? "https://project-manager-gamma-ten.vercel.app",
    token,
    agentToken,
    name:
      env.PM_RUNNER_NAME ??
      hostname()
        .split(".")[0]
        ?.toLowerCase()
        .replace(/[^a-z0-9-]/g, "-") ??
      "runner",
    hostname: hostname(),
    appKeys: (env.PM_APP_KEYS ?? "PM")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    agent: env.PM_AGENT ?? "agent:worker",
    repos,
    workRoot: env.PM_WORK_ROOT ?? join(homedir(), ".pm-runner", "worktrees"),
    maxConcurrent: Math.max(1, Number(env.PM_MAX_CONCURRENT ?? 1) || 1),
    minAvailableGb: Math.max(0, Number(env.PM_MIN_AVAILABLE_GB ?? 4) || 0),
    pollIntervalMs: Math.max(1000, Number(env.PM_POLL_INTERVAL_MS ?? 30_000) || 30_000),
    heartbeatIntervalMs: 30_000,
    executor: env.PM_EXECUTOR ?? "noop",
    autoMerge: env.PM_AUTO_MERGE === "true",
    maxOpenPrs: Math.max(0, Number(env.PM_MAX_OPEN_PRS ?? 4) || 0),
    previewSweepIntervalMs: Math.max(0, Number(env.PM_PREVIEW_SWEEP_INTERVAL_MS ?? 15 * 60_000) || 0),
    prKeeperIntervalMs: Math.max(0, Number(env.PM_PR_KEEPER_INTERVAL_MS ?? 10 * 60_000) || 0),
    vercelProject: env.PM_VERCEL_PROJECT ?? "project-manager",
    vercelTeam: env.PM_VERCEL_TEAM ?? "",
    selfUpdateIntervalMs: Math.max(0, Number(env.PM_SELF_UPDATE_INTERVAL_MS ?? 15 * 60_000) || 0),
    version: "0.1.0",
    chatEnabled: env.PM_CHAT_ENABLED !== "false",
    ollamaUrl: env.PM_OLLAMA_URL ?? "http://localhost:11434",
    chatPollActiveMs: Math.max(250, Number(env.PM_CHAT_POLL_ACTIVE_MS ?? 1500) || 1500),
    chatPollIdleMs: Math.max(1000, Number(env.PM_CHAT_POLL_IDLE_MS ?? 20_000) || 20_000),
    chatMcpToken,
    directorIntervalMs: Math.max(0, Number(env.PM_DIRECTOR_INTERVAL_MS ?? 2 * 60 * 60_000) || 0),
    directorMaxNewIssuesPerRun: Math.max(0, Number(env.PM_DIRECTOR_MAX_NEW_ISSUES ?? 3) || 0),
    directorEpicRef: env.PM_DIRECTOR_EPIC_REF ?? "",
    cloudMode: env.PM_CLOUD_MODE === "true",
    idleShutdownMinutes: Math.max(0, Number(env.PM_IDLE_SHUTDOWN_MINUTES ?? 30) || 0),
    ssmParams: {
      runnerToken: env.PM_SSM_RUNNER_TOKEN_PARAM ?? "",
      claudeOauth: env.PM_SSM_CLAUDE_OAUTH_PARAM ?? "",
      agentToken: env.PM_SSM_AGENT_TOKEN_PARAM ?? "",
      chatMcpToken: env.PM_SSM_CHAT_MCP_TOKEN_PARAM ?? "",
      gitPushToken: env.PM_SSM_GIT_PUSH_TOKEN_PARAM ?? "",
    },
    githubIdentity: env.PM_GITHUB_IDENTITY ?? "",
  };
  return cfg;
}

export function validateConfig(cfg: RunnerConfig): string[] {
  const problems: string[] = [];
  if (!cfg.token)
    problems.push("missing runner token (PM_RUNNER_TOKEN or ~/.config/project-manager/runner.token)");
  if (!cfg.appKeys.length) problems.push("PM_APP_KEYS is empty");
  if (cfg.executor !== "noop") {
    for (const key of cfg.appKeys)
      if (!cfg.repos[key]) problems.push(`no local repo for app ${key} (PM_REPOS)`);
  }
  return problems;
}
