import { describe, expect, it } from "vitest";
import {
  checkForUpdate,
  type SelfUpdateCommandResult,
  type SelfUpdateCommands,
  type SelfUpdateGit,
  selfUpdateRelevant,
  throttle,
} from "./self-update";
import type { Logger } from "./types";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

function fakeGit(opts: { from: string; to: string; paths?: string[]; fetchError?: Error }) {
  const checkouts: string[] = [];
  let fetched = false;
  const git: SelfUpdateGit = {
    currentSha: async () => opts.from,
    fetch: async () => {
      if (opts.fetchError) throw opts.fetchError;
      fetched = true;
    },
    remoteSha: async () => opts.to,
    changedPaths: async () => opts.paths ?? [],
    checkout: async (sha) => {
      checkouts.push(sha);
    },
  };
  return { git, checkouts, fetched: () => fetched };
}

function fakeCommands(opts: { installOk?: boolean; testOk?: boolean } = {}) {
  const calls: string[] = [];
  const result = (ok: boolean, tail: string): SelfUpdateCommandResult => ({ ok, tail });
  const commands: SelfUpdateCommands = {
    install: async () => {
      calls.push("install");
      return result(opts.installOk ?? true, "install output");
    },
    test: async () => {
      calls.push("test");
      return result(opts.testOk ?? true, "test output");
    },
  };
  return { commands, calls };
}

describe("selfUpdateRelevant", () => {
  it("matches apps/runner, packages/sdk, packages/shared and the lockfile", () => {
    expect(selfUpdateRelevant(["apps/runner/src/runner.ts"])).toBe(true);
    expect(selfUpdateRelevant(["packages/sdk/src/index.ts"])).toBe(true);
    expect(selfUpdateRelevant(["packages/shared/src/index.ts"])).toBe(true);
    expect(selfUpdateRelevant(["pnpm-lock.yaml"])).toBe(true);
  });

  it("ignores everything else", () => {
    expect(selfUpdateRelevant(["apps/web/src/page.tsx", "docs/product/vision.md"])).toBe(false);
    expect(selfUpdateRelevant([])).toBe(false);
  });
});

describe("checkForUpdate", () => {
  it("does nothing when origin hasn't moved", async () => {
    const { git, checkouts } = fakeGit({ from: "sha1", to: "sha1" });
    const { commands, calls } = fakeCommands();
    const result = await checkForUpdate({ git, commands, log: quiet });
    expect(result).toEqual({ updated: false });
    expect(checkouts).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("skips when origin moved but nothing relevant changed", async () => {
    const { git, checkouts } = fakeGit({ from: "sha1", to: "sha2", paths: ["apps/web/src/page.tsx"] });
    const { commands, calls } = fakeCommands();
    const result = await checkForUpdate({ git, commands, log: quiet });
    expect(result).toEqual({ updated: false });
    expect(checkouts).toEqual([]); // never checked out the new commit
    expect(calls).toEqual([]);
  });

  it("updates when relevant paths changed and install + tests pass", async () => {
    const { git, checkouts } = fakeGit({ from: "sha1", to: "sha2", paths: ["apps/runner/src/runner.ts"] });
    const { commands, calls } = fakeCommands();
    const result = await checkForUpdate({ git, commands, log: quiet });
    expect(result).toEqual({ updated: true, fromSha: "sha1", toSha: "sha2" });
    expect(checkouts).toEqual(["sha2"]); // only ever checked out the new commit
    expect(calls).toEqual(["install", "test"]);
  });

  it("keeps the old commit and reports the problem when install fails", async () => {
    const { git, checkouts } = fakeGit({ from: "sha1", to: "sha2", paths: ["pnpm-lock.yaml"] });
    const { commands, calls } = fakeCommands({ installOk: false });
    const warnings: string[] = [];
    const log: Logger = { ...quiet, warn: (m) => warnings.push(m) };
    const result = await checkForUpdate({ git, commands, log });
    expect(result.updated).toBe(false);
    expect(result.problem).toContain("pnpm install failed");
    expect(result.problem).toContain("sha2".slice(0, 8));
    expect(checkouts).toEqual(["sha2", "sha1"]); // tried the new commit, then reverted
    // never ran tests on a broken install; the second install restores the old commit's deps
    expect(calls).toEqual(["install", "install"]);
    // the fake install keeps failing, so the restore failure is surfaced loudly
    expect(result.problem).toContain("restoring dependencies for sha1 also failed");
    expect(warnings.some((w) => w.includes("pnpm install failed"))).toBe(true);
  });

  it("keeps the old commit and reports the problem when tests fail", async () => {
    const { git, checkouts } = fakeGit({
      from: "sha1",
      to: "sha2",
      paths: ["packages/shared/src/index.ts"],
    });
    const { commands, calls } = fakeCommands({ testOk: false });
    const warnings: string[] = [];
    const log: Logger = { ...quiet, warn: (m) => warnings.push(m) };
    const result = await checkForUpdate({ git, commands, log });
    expect(result.updated).toBe(false);
    expect(result.problem).toContain("runner tests failed");
    expect(checkouts).toEqual(["sha2", "sha1"]);
    // after reverting the code, dependencies are re-installed for the old commit
    expect(calls).toEqual(["install", "test", "install"]);
    expect(result.problem).not.toContain("WARNING");
    expect(warnings.some((w) => w.includes("runner tests failed"))).toBe(true);
  });

  it("reports a problem instead of throwing when fetch fails", async () => {
    const { git } = fakeGit({ from: "sha1", to: "sha1", fetchError: new Error("ECONNREFUSED") });
    const { commands } = fakeCommands();
    const result = await checkForUpdate({ git, commands, log: quiet });
    expect(result.updated).toBe(false);
    expect(result.problem).toContain("ECONNREFUSED");
  });
});

describe("throttle", () => {
  it("only runs the underlying check at most once per interval", async () => {
    let calls = 0;
    const check = async () => {
      calls++;
      return { updated: false };
    };
    let now = 0;
    const throttled = throttle(check, 1000, () => now);

    await throttled(); // first call always runs
    expect(calls).toBe(1);
    now = 500;
    await throttled(); // too soon
    expect(calls).toBe(1);
    now = 1000;
    await throttled(); // interval elapsed
    expect(calls).toBe(2);
  });
});
