/**
 * Protected paths (mirrors AGENTS.md / CODEOWNERS). Agent changes touching these fail the run
 * unless the issue carries the `allow-protected` label (set by the owner/planner deliberately).
 */
export const PROTECTED_PATTERNS: RegExp[] = [
  /^tests\/critical\//, // special-cased in protectedViolations: ADDING new files is allowed (PM-44)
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

const CRITICAL_TESTS = /^tests\/critical\//;

export interface ChangedFile {
  status: string; // A, M, D, R…
  path: string;
  /** Source path for renames/copies (R/C), so moves out of a protected dir are still caught. */
  oldPath?: string;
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
      const path = parts[parts.length - 1] ?? "";
      const oldPath = parts.length > 2 ? parts[1] : undefined;
      return { status, path, ...(oldPath ? { oldPath } : {}) };
    });
}

/**
 * Returns human-readable violations. Existing migrations may never be modified/deleted;
 * new migration files are fine (they come from `pnpm db:generate`). Likewise agents may ADD
 * new critical E2E tests (PM-44) — CI and the preview deployment run them — but modifying,
 * renaming or deleting an existing critical test still requires the label (never weaken a test).
 */
export function protectedViolations(files: ChangedFile[], labels: string[]): string[] {
  if (labels.includes(ALLOW_PROTECTED_LABEL)) return [];
  const out: string[] = [];
  for (const f of files) {
    if (CRITICAL_TESTS.test(f.path) || (f.oldPath && CRITICAL_TESTS.test(f.oldPath))) {
      if (f.status !== "A" || f.oldPath) {
        const verb = f.status === "D" ? "deleted" : f.oldPath ? "renamed" : "modified";
        out.push(
          `${f.oldPath ?? f.path} (existing critical tests must not be ${verb}; only new files may be added)`,
        );
      }
      continue;
    }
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
