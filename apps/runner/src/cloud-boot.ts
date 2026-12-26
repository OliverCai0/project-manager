/**
 * Cloud runner boot sequence (PM-60), run once at startup before the main loop when
 * `config.cloudMode` is on:
 *
 *  1. Materialize secrets from SSM into 0600 token files under the runner's home — the runner
 *     token, Claude OAuth token, agent token, chat-MCP token and the dedicated GitHub push
 *     token. Nothing is baked into the machine image. `config.ts` then reads them from those
 *     files exactly as it does on the Mac.
 *  2. Set up the dedicated, limited GitHub identity (PM-16) so PRs are pushed by a bot account,
 *     not the owner's login. Configurable here; the owner provisions the identity + token later.
 *
 * SSM access is behind the `SecretProvider` interface (see secrets.ts) so this whole sequence is
 * tested with a fake and never touches AWS.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { configDir, type RunnerConfig } from "./config";
import { materializeSecrets, type SecretProvider, type SecretSpec } from "./secrets";
import type { Logger } from "./types";
import { type ExecResult, exec } from "./workspace/exec";

/** Map the configured SSM parameter names to their destination 0600 files (matches config.ts). */
export function secretSpecs(config: RunnerConfig): SecretSpec[] {
  const p = config.ssmParams;
  return [
    { name: p.runnerToken, file: "runner.token" },
    { name: p.claudeOauth, file: "claude-oauth.token" },
    { name: p.agentToken, file: "agent-worker.token" },
    { name: p.chatMcpToken, file: "chat-mcp.token" },
    { name: p.gitPushToken, file: "git-push.token" },
  ].filter((s) => s.name);
}

export async function materializeCloudSecrets(opts: {
  config: RunnerConfig;
  provider: SecretProvider;
  home: string;
  log: Logger;
}): Promise<string[]> {
  const specs = secretSpecs(opts.config);
  if (!specs.length) {
    opts.log.info("cloud boot: no SSM parameters configured; nothing to materialize");
    return [];
  }
  return materializeSecrets({ provider: opts.provider, home: opts.home, specs, log: opts.log });
}

/**
 * Authenticate the `gh` CLI (and git-over-https) as the dedicated push identity using the token
 * just materialized at `<home>/.config/project-manager/git-push.token`. `gh` stores the login in
 * its own config, so subsequent `git push` / `gh pr create` use the bot identity even though the
 * token env var is stripped from every subprocess (secrets never reach the agent). The token is
 * passed on stdin and never logged.
 *
 * Returns true when the identity was configured, false when no token is present (the runner then
 * falls back to the owner's existing `gh` login, same as on the Mac).
 */
export async function setupGitHubIdentity(opts: {
  config: RunnerConfig;
  home: string;
  log: Logger;
  exec?: (
    cmd: string,
    args: string[],
    o: { cwd: string; timeoutMs?: number; input?: string },
  ) => Promise<ExecResult>;
}): Promise<boolean> {
  const run = opts.exec ?? exec;
  const tokenPath = join(configDir(opts.home), "git-push.token");
  const token = await readFile(tokenPath, "utf8").then(
    (t) => t.trim(),
    () => "",
  );
  if (!token) {
    opts.log.info("cloud boot: no dedicated GitHub push token; using the existing gh login", {
      identity: opts.config.githubIdentity || "(owner default)",
    });
    return false;
  }
  const login = await run("gh", ["auth", "login", "--with-token"], {
    cwd: process.cwd(),
    timeoutMs: 20_000,
    input: token,
  });
  if (login.code !== 0) {
    opts.log.error("cloud boot: gh auth login failed", { tail: login.tail.slice(-300) });
    return false;
  }
  // Route git's own credential lookups through gh so plain `git push` over https uses the bot.
  await run("gh", ["auth", "setup-git"], { cwd: process.cwd(), timeoutMs: 20_000 }).catch(() => undefined);
  if (opts.config.githubIdentity) {
    const email = `${opts.config.githubIdentity}@users.noreply.github.com`;
    await run("git", ["config", "--global", "user.name", opts.config.githubIdentity], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
    }).catch(() => undefined);
    await run("git", ["config", "--global", "user.email", email], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
    }).catch(() => undefined);
  }
  opts.log.info("cloud boot: dedicated GitHub push identity configured", {
    identity: opts.config.githubIdentity || "(from token)",
  });
  return true;
}

/** Full cloud boot: materialize secrets, then set up the push identity. */
export async function cloudBoot(opts: {
  config: RunnerConfig;
  provider: SecretProvider;
  home: string;
  log: Logger;
}): Promise<void> {
  opts.log.info("cloud boot starting", {
    idleShutdownMinutes: opts.config.idleShutdownMinutes,
    githubIdentity: opts.config.githubIdentity || "(owner default)",
  });
  await materializeCloudSecrets(opts);
  await setupGitHubIdentity({ config: opts.config, home: opts.home, log: opts.log });
}
