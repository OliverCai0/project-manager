/**
 * Secret sourcing for the cloud runner (PM-60).
 *
 * A cloud box must never have its runner token or Claude OAuth token baked into the machine
 * image. Instead they live in AWS SSM Parameter Store (SecureString) and are pulled at boot and
 * written to 0600 token files under the runner's home — exactly where `config.ts` already looks
 * for them. SSM access sits behind the `SecretProvider` interface so tests use a fake and never
 * touch AWS.
 *
 * Invariant (acceptance criterion): every secret this module writes lands in a 0600 file inside
 * the runner's own `~/.config/project-manager` directory and nowhere else. No secret value is
 * ever logged.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { configDir } from "./config";
import type { Logger } from "./types";
import { type ExecResult, exec } from "./workspace/exec";

/** Fetches a single secret value by its provider-specific name (e.g. an SSM parameter name). */
export interface SecretProvider {
  /** Returns the decrypted value, or null when the name is not set. Throws on transport errors. */
  get(name: string): Promise<string | null>;
}

export interface SecretSpec {
  /** The provider name to fetch (an SSM parameter name). Empty specs are skipped by the caller. */
  name: string;
  /** Basename of the 0600 file to write under the config dir, e.g. "runner.token". */
  file: string;
}

/**
 * Real provider: `aws ssm get-parameter --with-decryption`. The CLI is used (not the SDK) so the
 * runner has no extra npm dependency and inherits the instance role's credentials automatically.
 * `exec` is injectable for tests.
 */
export function ssmSecretProvider(
  opts: {
    region?: string;
    exec?: (cmd: string, args: string[], o: { cwd: string; timeoutMs?: number }) => Promise<ExecResult>;
  } = {},
): SecretProvider {
  const run = opts.exec ?? exec;
  return {
    get: async (name) => {
      const args = [
        "ssm",
        "get-parameter",
        "--name",
        name,
        "--with-decryption",
        "--query",
        "Parameter.Value",
        "--output",
        "text",
      ];
      if (opts.region) args.push("--region", opts.region);
      const r = await run("aws", args, { cwd: process.cwd(), timeoutMs: 15_000 });
      if (r.code !== 0) {
        // ParameterNotFound is a real boot problem (the owner must provision it); surface it,
        // never the parameter value.
        throw new Error(
          `aws ssm get-parameter '${name}' failed (exit ${r.code}): ${r.stderr.trim().slice(-300)}`,
        );
      }
      const value = r.stdout.trim();
      return value && value !== "None" ? value : null;
    },
  };
}

/** In-memory provider for tests: never touches AWS. */
export function fakeSecretProvider(values: Record<string, string | null>): SecretProvider {
  return { get: async (name) => (name in values ? values[name] : null) ?? null };
}

/**
 * Fetch each spec and write its value to `<home>/.config/project-manager/<file>` with mode 0600.
 * The directory is created 0700. Specs whose value is null/empty are skipped (the owner may not
 * have provisioned every parameter yet). Returns the paths actually written. Never logs a value.
 */
export async function materializeSecrets(opts: {
  provider: SecretProvider;
  /** The runner's home directory; all files land under `<home>/.config/project-manager`. */
  home: string;
  specs: SecretSpec[];
  log: Logger;
}): Promise<string[]> {
  const dir = configDir(opts.home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // A restrictive mkdir mode can be loosened by a permissive umask; force it.
  await chmod(dir, 0o700).catch(() => {});
  const written: string[] = [];
  for (const spec of opts.specs) {
    if (!spec.name) continue;
    // Defense in depth: the target is always a plain file directly under the config dir — a spec
    // can never traverse out of it.
    if (spec.file !== basename(spec.file) || spec.file.startsWith(".")) {
      throw new Error(`invalid secret file name '${spec.file}'`);
    }
    const value = await opts.provider.get(spec.name);
    if (!value) {
      opts.log.info("secret not provisioned; skipping", { param: spec.name, file: spec.file });
      continue;
    }
    const path = join(dir, spec.file);
    await writeFile(path, `${value}\n`, { mode: 0o600 });
    // writeFile's mode is also subject to umask; chmod guarantees 0600.
    await chmod(path, 0o600);
    opts.log.info("secret materialized", { param: spec.name, file: spec.file });
    written.push(path);
  }
  return written;
}
