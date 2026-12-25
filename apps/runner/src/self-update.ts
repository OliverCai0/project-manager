/**
 * Runner self-update (PM-43). launchd pins this daemon to a dedicated checkout of `origin/main`
 * (see README "Run as a background service"), so merged runner changes otherwise sit until a
 * human runs `git checkout origin/main && pnpm install && launchctl kickstart -k` by hand, timed
 * around in-flight runs so the checkout isn't swapped mid-run.
 *
 * This module does that automatically: when idle, fetch origin; only if the diff touches
 * `apps/runner/`, `packages/sdk/`, `packages/shared/` or the lockfile, check out the new commit,
 * `pnpm install --frozen-lockfile`, then the runner's own unit tests. Only once both pass does
 * the caller exit with `SELF_UPDATE_EXIT_CODE` so `KeepAlive` restarts it onto the new code. Any
 * failure along the way (fetch, install, tests) resets the checkout to the commit it started
 * from — the daemon keeps running the old, known-working code rather than claiming it's healthy
 * on a broken one.
 */
import { RESOURCE_LIMIT_ENV } from "./resources";
import type { Logger } from "./types";
import { exec, run, sanitizedEnv } from "./workspace/exec";

/** Distinct exit code so a self-update restart is told apart from a crash (1) or clean shutdown (0) in the log. */
export const SELF_UPDATE_EXIT_CODE = 75;

/** Only these paths matter: everything the running daemon's code and its direct runtime deps live in. */
const WATCHED_PATHS = [/^apps\/runner\//, /^packages\/sdk\//, /^packages\/shared\//, /^pnpm-lock\.yaml$/];

export function selfUpdateRelevant(paths: string[]): boolean {
  return paths.some((p) => WATCHED_PATHS.some((re) => re.test(p)));
}

export interface SelfUpdateGit {
  /** The checkout's current commit. */
  currentSha(): Promise<string>;
  /** `git fetch` the tracked remote/branch without touching the working tree. */
  fetch(): Promise<void>;
  /** The remote's HEAD commit after fetch. */
  remoteSha(): Promise<string>;
  /** Paths touched between two commits. */
  changedPaths(from: string, to: string): Promise<string[]>;
  /** Check out the given commit (detached). */
  checkout(sha: string): Promise<void>;
}

export interface SelfUpdateCommandResult {
  ok: boolean;
  /** Tail of combined output, included in the warning log on failure. */
  tail: string;
}

export interface SelfUpdateCommands {
  /** `pnpm install --frozen-lockfile`. */
  install(): Promise<SelfUpdateCommandResult>;
  /** The runner's own unit tests, resource-limited. */
  test(): Promise<SelfUpdateCommandResult>;
}

export interface SelfUpdateResult {
  updated: boolean;
  /** Set when an update was attempted and failed; the checkout stayed on `fromSha`. */
  problem?: string;
  fromSha?: string;
  toSha?: string;
}

/**
 * Runs one check-and-apply cycle. Never throws: any unexpected failure (e.g. a network error on
 * fetch) is reported as a problem with `updated: false`, same as a failed install/test, so a
 * broken remote or flaky network never takes the daemon down.
 */
export async function checkForUpdate(opts: {
  git: SelfUpdateGit;
  commands: SelfUpdateCommands;
  log: Logger;
}): Promise<SelfUpdateResult> {
  const { git, commands, log } = opts;
  try {
    const from = await git.currentSha();
    await git.fetch();
    const to = await git.remoteSha();
    if (to === from) return { updated: false };

    const paths = await git.changedPaths(from, to);
    if (!selfUpdateRelevant(paths)) {
      log.info("self-update: new commits, but nothing relevant changed", { from, to });
      return { updated: false };
    }

    log.info("self-update: relevant changes found; updating", { from, to, paths });
    await git.checkout(to);

    // Rolling back must restore the old commit's dependencies too: after a (partial) install at
    // `to`, node_modules matches the new lockfile, and the next restart (crash, reboot) would run
    // the old code against it.
    const rollback = async (): Promise<string> => {
      await git.checkout(from);
      const restored = await commands.install().catch(() => ({ ok: false, tail: "install threw" }));
      return restored.ok
        ? ""
        : ` — WARNING: restoring dependencies for ${from.slice(0, 8)} also failed; a restart may not come up cleanly: ${restored.tail.slice(-300)}`;
    };

    const install = await commands.install();
    if (!install.ok) {
      const restoreNote = await rollback();
      const problem = `self-update: pnpm install failed at ${to.slice(0, 8)}, staying on ${from.slice(0, 8)}: ${install.tail.slice(-800)}${restoreNote}`;
      log.warn(problem);
      return { updated: false, problem, fromSha: from, toSha: to };
    }

    const test = await commands.test();
    if (!test.ok) {
      const restoreNote = await rollback();
      const problem = `self-update: runner tests failed at ${to.slice(0, 8)}, staying on ${from.slice(0, 8)}: ${test.tail.slice(-800)}${restoreNote}`;
      log.warn(problem);
      return { updated: false, problem, fromSha: from, toSha: to };
    }

    log.info("self-update: install + tests passed; restarting on the new commit", { from, to });
    return { updated: true, fromSha: from, toSha: to };
  } catch (err) {
    const problem = `self-update check failed: ${err instanceof Error ? err.message : String(err)}`;
    log.warn(problem);
    return { updated: false, problem };
  }
}

/**
 * Wraps `checkForUpdate` (or any check) so it only actually runs at most once per `intervalMs`;
 * calls in between return `{ updated: false }` immediately without touching git. `clock` is
 * injectable for tests.
 */
export function throttle(
  check: () => Promise<SelfUpdateResult>,
  intervalMs: number,
  clock: () => number = Date.now,
): () => Promise<SelfUpdateResult> {
  let last = -Infinity;
  return async () => {
    const now = clock();
    if (now - last < intervalMs) return { updated: false };
    last = now;
    return check();
  };
}

/** Real git adapter operating on the runner's own checkout (the directory the daemon runs from). */
export function gitSelfUpdate(dir: string, opts: { remote?: string; branch?: string } = {}): SelfUpdateGit {
  const remote = opts.remote ?? "origin";
  const branch = opts.branch ?? "main";
  return {
    currentSha: () => run("git", ["rev-parse", "HEAD"], dir),
    fetch: async () => {
      await run("git", ["fetch", remote, branch], dir);
    },
    remoteSha: () => run("git", ["rev-parse", `${remote}/${branch}`], dir),
    changedPaths: async (from, to) => {
      const out = await run("git", ["diff", "--name-only", `${from}..${to}`], dir);
      return out.split("\n").filter(Boolean);
    },
    checkout: async (sha) => {
      await run("git", ["checkout", "--detach", "-q", sha], dir);
    },
  };
}

/** Real pnpm adapter: install + the runner's own unit tests, both resource-limited (PM-31). */
export function pnpmSelfUpdateCommands(dir: string, signal?: AbortSignal): SelfUpdateCommands {
  const runCmd = async (args: string[]): Promise<SelfUpdateCommandResult> => {
    const r = await exec("pnpm", args, {
      cwd: dir,
      env: sanitizedEnv(RESOURCE_LIMIT_ENV),
      signal,
      timeoutMs: 10 * 60_000,
    });
    return { ok: r.code === 0, tail: r.tail };
  };
  return {
    install: () => runCmd(["install", "--frozen-lockfile"]),
    test: () => runCmd(["--filter", "@pm/runner", "test"]),
  };
}
