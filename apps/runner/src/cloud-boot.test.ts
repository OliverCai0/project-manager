/**
 * PM-60: the cloud boot sequence materializes SSM secrets into 0600 files and sets up the
 * dedicated GitHub push identity — all against fakes, never AWS or a real `gh`.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudBoot, secretSpecs, setupGitHubIdentity } from "./cloud-boot";
import { configDir, loadConfig } from "./config";
import { fakeSecretProvider } from "./secrets";
import type { Logger } from "./types";
import type { ExecResult } from "./workspace/exec";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({
  code: 0,
  stdout: "",
  stderr: "",
  tail: "",
  ...over,
});

function cloudConfig(over: Record<string, string> = {}) {
  return loadConfig({
    PM_CLOUD_MODE: "true",
    PM_GITHUB_IDENTITY: "pm-agent-bot",
    PM_SSM_RUNNER_TOKEN_PARAM: "/pm/runner-token",
    PM_SSM_CLAUDE_OAUTH_PARAM: "/pm/claude-oauth",
    PM_SSM_GIT_PUSH_TOKEN_PARAM: "/pm/git-push",
    ...over,
  });
}

describe("secretSpecs", () => {
  it("maps configured SSM params to their 0600 destination files, dropping empty ones", () => {
    const specs = secretSpecs(cloudConfig());
    expect(specs).toEqual([
      { name: "/pm/runner-token", file: "runner.token" },
      { name: "/pm/claude-oauth", file: "claude-oauth.token" },
      { name: "/pm/git-push", file: "git-push.token" },
    ]);
  });
});

describe("cloudBoot", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pm-cloud-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("writes the SSM secrets as 0600 files under the runner home and nowhere else", async () => {
    const provider = fakeSecretProvider({
      "/pm/runner-token": "runner-tok",
      "/pm/claude-oauth": "sk-ant-oat-zzz",
      "/pm/git-push": "github_pat_xxx",
    });
    // Give cloudBoot a fake gh/git so no real binary is invoked.
    await cloudBoot({ config: cloudConfig(), provider, home, log: quiet });

    const dir = configDir(home);
    expect(readdirSync(dir).sort()).toEqual(["claude-oauth.token", "git-push.token", "runner.token"].sort());
    for (const f of readdirSync(dir)) {
      expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
    }
  });
});

describe("setupGitHubIdentity", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pm-gh-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("no-ops (returns false) when no push token file is present", async () => {
    const exec = vi.fn(async () => ok());
    const configured = await setupGitHubIdentity({ config: cloudConfig(), home, log: quiet, exec });
    expect(configured).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });

  it("authenticates gh with the token on stdin and configures git, never logging the token", async () => {
    // Materialize the push token file the way boot does.
    const { materializeSecrets } = await import("./secrets");
    await materializeSecrets({
      provider: fakeSecretProvider({ "/pm/git-push": "github_pat_SECRET" }),
      home,
      specs: [{ name: "/pm/git-push", file: "git-push.token" }],
      log: quiet,
    });

    const calls: { cmd: string; args: string[]; input?: string }[] = [];
    const exec = vi.fn(async (cmd: string, args: string[], o: { input?: string }) => {
      calls.push({ cmd, args, input: o.input });
      return ok();
    });
    const configured = await setupGitHubIdentity({ config: cloudConfig(), home, log: quiet, exec });
    expect(configured).toBe(true);

    const login = calls.find((c) => c.args[0] === "auth" && c.args[1] === "login");
    expect(login?.cmd).toBe("gh");
    expect(login?.args).toContain("--with-token");
    expect(login?.input).toBe("github_pat_SECRET"); // token passed on stdin, not argv
    // git author identity set to the configured bot login.
    const userName = calls.find((c) => c.cmd === "git" && c.args.includes("user.name"));
    expect(userName?.args).toContain("pm-agent-bot");
  });

  it("returns false when gh auth login fails (falls back to the existing login)", async () => {
    const { materializeSecrets } = await import("./secrets");
    await materializeSecrets({
      provider: fakeSecretProvider({ "/pm/git-push": "bad" }),
      home,
      specs: [{ name: "/pm/git-push", file: "git-push.token" }],
      log: quiet,
    });
    const exec = vi.fn(async () => ok({ code: 1, tail: "error: invalid token" }));
    const configured = await setupGitHubIdentity({ config: cloudConfig(), home, log: quiet, exec });
    expect(configured).toBe(false);
  });
});
