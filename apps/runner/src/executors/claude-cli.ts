/**
 * Shared helpers for invoking the Claude Code CLI (used by the worker and reviewer steps).
 *
 * Cost safety: ANTHROPIC_* env vars are stripped so the CLI can only use the owner's logged-in
 * subscription — never a metered API key.
 */
import { sanitizedEnv } from "../workspace/exec";

export const CLAUDE_BIN = () => process.env.PM_CLAUDE_BIN ?? "claude";

/** Child env: secrets stripped (incl. ANTHROPIC_* so only the subscription login can be used). */
export function claudeEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = sanitizedEnv(extra);
  for (const k of Object.keys(env)) if (k.startsWith("ANTHROPIC_")) delete env[k];
  return env;
}
