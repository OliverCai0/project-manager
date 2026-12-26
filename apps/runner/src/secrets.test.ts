/**
 * PM-60 acceptance: no secret is written to disk outside a 0600 file under the runner's home.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configDir } from "./config";
import { fakeSecretProvider, materializeSecrets, ssmSecretProvider } from "./secrets";
import type { Logger } from "./types";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

describe("materializeSecrets", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pm-home-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("writes each secret to a 0600 file under <home>/.config/project-manager", async () => {
    const provider = fakeSecretProvider({
      "/pm/runner-token": "runner-secret-value",
      "/pm/claude-oauth": "sk-ant-oat-xxx",
    });
    const written = await materializeSecrets({
      provider,
      home,
      specs: [
        { name: "/pm/runner-token", file: "runner.token" },
        { name: "/pm/claude-oauth", file: "claude-oauth.token" },
      ],
      log: quiet,
    });

    const dir = configDir(home);
    expect(written.sort()).toEqual([join(dir, "claude-oauth.token"), join(dir, "runner.token")].sort());

    for (const path of written) {
      // Mode is exactly 0600.
      expect(statSync(path).mode & 0o777).toBe(0o600);
      // Lives under the config dir (and therefore under home) — never traverses out.
      expect(relative(dir, path).startsWith("..")).toBe(false);
      expect(path.startsWith(home)).toBe(true);
    }
    expect(readFileSync(join(dir, "runner.token"), "utf8").trim()).toBe("runner-secret-value");

    // The config dir itself is 0700, and holds ONLY the two secret files (nothing leaked elsewhere).
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual(["claude-oauth.token", "runner.token"]);
  });

  it("skips secrets the owner hasn't provisioned yet (null value)", async () => {
    const provider = fakeSecretProvider({ "/pm/runner-token": "v" }); // claude param absent
    const written = await materializeSecrets({
      provider,
      home,
      specs: [
        { name: "/pm/runner-token", file: "runner.token" },
        { name: "/pm/claude-oauth", file: "claude-oauth.token" },
      ],
      log: quiet,
    });
    expect(written).toEqual([join(configDir(home), "runner.token")]);
    expect(readdirSync(configDir(home))).toEqual(["runner.token"]);
  });

  it("never logs a secret value", async () => {
    const lines: string[] = [];
    const log: Logger = {
      info: (m, d) => lines.push(`${m} ${JSON.stringify(d ?? {})}`),
      warn: (m, d) => lines.push(`${m} ${JSON.stringify(d ?? {})}`),
      error: (m, d) => lines.push(`${m} ${JSON.stringify(d ?? {})}`),
    };
    await materializeSecrets({
      provider: fakeSecretProvider({ "/pm/runner-token": "TOP-SECRET-abc123" }),
      home,
      specs: [{ name: "/pm/runner-token", file: "runner.token" }],
      log,
    });
    expect(lines.join("\n")).not.toContain("TOP-SECRET-abc123");
  });

  it("rejects a file name that would escape the config dir", async () => {
    await expect(
      materializeSecrets({
        provider: fakeSecretProvider({ x: "v" }),
        home,
        specs: [{ name: "x", file: "../escape.token" }],
        log: quiet,
      }),
    ).rejects.toThrow(/invalid secret file name/);
  });
});

describe("ssmSecretProvider", () => {
  it("shells out to `aws ssm get-parameter --with-decryption` and returns the value", async () => {
    const exec = vi.fn(async (_cmd: string, _args: string[], _o: { cwd: string; timeoutMs?: number }) => ({
      code: 0,
      stdout: "the-value\n",
      stderr: "",
      tail: "",
    }));
    const provider = ssmSecretProvider({ region: "us-east-1", exec });
    const value = await provider.get("/pm/runner-token");
    expect(value).toBe("the-value");
    const [cmd, args] = exec.mock.calls[0] ?? [];
    expect(cmd).toBe("aws");
    expect(args).toEqual([
      "ssm",
      "get-parameter",
      "--name",
      "/pm/runner-token",
      "--with-decryption",
      "--query",
      "Parameter.Value",
      "--output",
      "text",
      "--region",
      "us-east-1",
    ]);
  });

  it("treats the CLI's literal 'None' as not-set", async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: "None\n", stderr: "", tail: "" }));
    expect(await ssmSecretProvider({ exec }).get("/pm/x")).toBeNull();
  });

  it("throws (never swallows) when the parameter is missing", async () => {
    const exec = vi.fn(async () => ({
      code: 255,
      stdout: "",
      stderr: "ParameterNotFound",
      tail: "ParameterNotFound",
    }));
    await expect(ssmSecretProvider({ exec }).get("/pm/missing")).rejects.toThrow(/ParameterNotFound/);
  });
});
