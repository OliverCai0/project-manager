/**
 * Classifies an agent-step error as an infrastructure problem vs a genuine agent failure
 * (PM-46, incident 2026-12-15). Transport errors, auth errors, rate/usage limits and
 * stalls/timeouts are the runner's or Anthropic's fault, not the agent's: the run finishes
 * `cancelled` instead of `failed` so it never burns one of the issue's limited attempts
 * (`requeueIssue` only counts an attempt for `status === "failed"`).
 */
import { isAuthError } from "./executors/claude-stream";

const INFRA_ERROR =
  /connection closed|connection reset|stalled mid-stream|socket hang up|ECONNRESET|ETIMEDOUT|network error|overloaded|\b5\d{2}\b|internal server error|bad gateway|service unavailable|gateway timeout|rate[ _-]?limit|usage limit|quota exceeded|too many requests|\b429\b|exited \d+ without a result|no output for|exceeded its .* hard cap/i;

export function isInfraError(text: string): boolean {
  return isAuthError(text) || INFRA_ERROR.test(text);
}
