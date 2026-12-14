/**
 * Protected paths (mirrors AGENTS.md / CODEOWNERS). Agent changes touching these fail the run
 * unless the issue carries the `allow-protected` label (set by the owner/planner deliberately).
 */
export const PROTECTED_PATTERNS: RegExp[] = [
  /^tests\/critical\//,
  /^\.github\//,
  /^\.githooks\//,
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
  /^biome\.json$/,
  /^playwright\.config\.ts$/,
  /^turbo\.json$/,
  /^\.env/,
];

export const ALLOW_PROTECTED_LABEL = "allow-protected";

export interface ChangedFile {
  status: string; // A, M, D, R…
  path: string;
}

/** Parse `git diff --name-status` output. */
export function parseNameStatus(out: string): ChangedFile[] {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const parts = l.split(/\t/);
      const status = (parts[0] ?? "").charAt(0);
      return { status, path: parts[parts.length - 1] ?? "" };
    });
}

/**
 * Returns human-readable violations. Existing migrations may never be modified/deleted;
 * new migration files are fine (they come from `pnpm db:generate`).
 */
export function protectedViolations(files: ChangedFile[], labels: string[]): string[] {
  if (labels.includes(ALLOW_PROTECTED_LABEL)) return [];
  const out: string[] = [];
  for (const f of files) {
    if (f.path.startsWith("packages/db/migrations/")) {
      // New SQL migrations (from `pnpm db:generate`) are fine, and so are the journal/snapshot
      // updates that accompany them. Editing or deleting an existing .sql migration is not.
      const isSql = f.path.endsWith(".sql");
      if (isSql && f.status !== "A") {
        out.push(`${f.path} (existing migrations must not be ${f.status === "D" ? "deleted" : "modified"})`);
      }
      if (!isSql && f.status === "D") out.push(`${f.path} (migration metadata must not be deleted)`);
      continue;
    }
    if (PROTECTED_PATTERNS.some((re) => re.test(f.path))) out.push(f.path);
  }
  return out;
}
