/**
 * Shared helpers for invoking the Claude Code CLI (used by the worker and reviewer steps).
 *
 * Cost safety: ANTHROPIC_* env vars are stripped so the CLI can only use the owner's logged-in
 * subscription — never a metered API key.
 *
 * Long-lived auth (PM-54): the interactive CLI login (keychain-backed) can be logged out by a
 * macOS update, a `claude` version bump, or a manual sign-out — silently stalling the runner.
 * A long-lived subscription OAuth token from `claude setup-token` survives that: read from the
 * macOS Keychain (preferred) or a 0600 token file, and passed to the child as
 * CLAUDE_CODE_OAUTH_TOKEN. The token is never logged or returned in any problem string.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { RESOURCE_LIMIT_ENV } from "../resources";
import { exec, sanitizedEnv } from "../workspace/exec";

export const CLAUDE_BIN = () => process.env.PM_CLAUDE_BIN ?? "claude";
const SECURITY_BIN = () => process.env.PM_SECURITY_BIN ?? "security";
const KEYCHAIN_SERVICE = "pm-runner-claude-oauth-token";

export const claudeOauthTokenFile = () =>
  process.env.PM_CLAUDE_OAUTH_TOKEN_FILE ??
  join(homedir(), ".config", "project-manager", "claude-oauth.token");

export interface OauthTokenResult {
  token: string | null;
  /** Owner-actionable preflight problem (e.g. bad file permissions). Never contains the token. */
  problem: string | null;
}

async function readFromKeychain(): Promise<string | null> {
  try {
    const r = await exec(SECURITY_BIN(), ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], {
      cwd: process.cwd(),
      timeoutMs: 5000,
    });
    const token = r.stdout.trim();
    return r.code === 0 && token ? token : null;
  } catch {
    return null;
  }
}

async function readFromFile(): Promise<OauthTokenResult> {
  const path = claudeOauthTokenFile();
  let mode: number;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch {
    return { token: null, problem: null }; // not configured — fall back to interactive login
  }
  if (mode !== 0o600) {
    return {
      token: null,
      problem: `Claude auth: token file ${path} must be mode 0600 (found ${mode.toString(8)}) — run \`chmod 600 ${path}\``,
    };
  }
  const token = (await readFile(path, "utf8")).trim();
  return { token: token || null, problem: null };
}

/**
 * Long-lived subscription OAuth token (PM-54): macOS Keychain first, then the token file.
 * Neither source being configured is not a problem — the interactive CLI login is still checked.
 */
export async function readClaudeOauthToken(): Promise<OauthTokenResult> {
  const keychainToken = await readFromKeychain();
  if (keychainToken) return { token: keychainToken, problem: null };
  return readFromFile();
}

/** Child env: secrets stripped (incl. ANTHROPIC_* so only the subscription login can be used). */
export async function claudeEnv(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const { token } = await readClaudeOauthToken();
  // Resource limits apply to everything the agent runs (pnpm validate, vitest, tsc…).
  const env = sanitizedEnv({
    ...RESOURCE_LIMIT_ENV,
    ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
    ...extra,
    // Claude Code keeps CLAUDE_CODE_OAUTH_TOKEN for its own API calls but strips credentials from
    // the Bash commands, hooks and stdio MCP servers it spawns, so a prompt-injected `echo $…`
    // can't read the subscription token (PM-54 review). Set last so callers can't turn it off.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
  });
  for (const k of Object.keys(env)) if (k.startsWith("ANTHROPIC_")) delete env[k];
  return env;
}
