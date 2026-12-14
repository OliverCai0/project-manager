import { spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Combined output tail (for logs/events). */
  tail: string;
}

/** Env vars that must never reach agent / validation subprocesses. */
const SECRET_ENV = [
  /^PM_RUNNER_TOKEN/,
  /^PM_.*TOKEN/,
  /SECRET/,
  /^AWS_/,
  /^VERCEL_.*TOKEN/,
  /^GH_TOKEN$/,
  /^GITHUB_TOKEN$/,
  // Turborepo remote-cache credentials/config: agents and validation must never read or write
  // a shared cache (PM-30). TURBO_FORCE etc. are re-added per-call via `extra` where needed.
  /^TURBO_/,
];

export function sanitizedEnv(extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (SECRET_ENV.some((re) => re.test(k))) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/**
 * Run a command without a shell (args are passed verbatim). Output is streamed to `onLine`
 * and capped in memory. Rejects only on spawn failure; non-zero exit is returned as `code`.
 */
export function exec(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
    onLine?: (line: string, stream: "stdout" | "stderr") => void;
  },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? sanitizedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cap = 2_000_000;
    let stdout = "";
    let stderr = "";
    const tailLines: string[] = [];
    const push = (stream: "stdout" | "stderr") => {
      let pending = "";
      return (chunk: Buffer) => {
        const s = chunk.toString();
        if (stream === "stdout" && stdout.length < cap) stdout += s;
        if (stream === "stderr" && stderr.length < cap) stderr += s;
        pending += s;
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const l of lines) {
          tailLines.push(l);
          if (tailLines.length > 80) tailLines.shift();
          opts.onLine?.(l, stream);
        }
      };
    };
    child.stdout?.on("data", push("stdout"));
    child.stderr?.on("data", push("stderr"));
    const kill = () => child.kill("SIGTERM");
    opts.signal?.addEventListener("abort", kill, { once: true });
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : undefined;
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, sig) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", kill);
      resolve({ code: code ?? (sig ? 128 : 1), stdout, stderr, tail: tailLines.join("\n") });
    });
  });
}

/** exec() that throws on non-zero exit (for git plumbing). */
export async function run(cmd: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const r = await exec(cmd, args, { cwd, signal });
  if (r.code !== 0)
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}
