/**
 * PM-60 acceptance: the bootstrap script is idempotent, provable in CI inside a container with
 * no AWS. We run the *real* `apps/runner/aws/bootstrap.sh` against a sandbox PATH of fake package
 * managers (so nothing is actually installed and no sudo/apt is needed), on a clean fake HOME.
 *
 * - Run 1 (clean box): the install steps fire — gitleaks (curl | tar) and the Claude CLI (npm)
 *   are installed into the sandbox.
 * - Run 2 (already provisioned): every step's presence guard short-circuits, so no install
 *   command runs at all. That no-op second run is what "idempotent" means here.
 *
 * The container variant (apps/runner/aws/Dockerfile.bootstrap-test) does the same end-to-end on a
 * bare ubuntu image; this test is the docker-free check that runs on every PR via `pnpm test`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "aws", "bootstrap.sh");

/** Fake executables placed first on PATH so the script never touches the real system. */
const FAKES: Record<string, string> = {
  // sudo: drop leading flags (e.g. -E) and exec the rest, so `$SUDO <cmd>` just runs our fake cmd.
  sudo: `#!/usr/bin/env bash
echo "sudo $*" >> "$FAKECALLS"
while [ "\${1:0:1}" = "-" ]; do shift; done
exec "$@"`,
  "apt-get": `#!/usr/bin/env bash
echo "apt-get $*" >> "$FAKECALLS"
exit 0`,
  git: `#!/usr/bin/env bash
echo "git $*" >> "$FAKECALLS"
exit 0`,
  tar: `#!/usr/bin/env bash
echo "tar $*" >> "$FAKECALLS"
dir="."; member=""
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2;;
    -*) shift;;
    *) member="$1"; shift;;
  esac
done
if [ -n "$member" ]; then
  printf '#!/usr/bin/env bash\\necho "gitleaks version 8.30.1"\\n' > "$dir/$member"
  chmod +x "$dir/$member"
fi
exit 0`,
  curl: `#!/usr/bin/env bash
echo "curl $*" >> "$FAKECALLS"
exit 0`,
  node: `#!/usr/bin/env bash
echo "node $*" >> "$FAKECALLS"
case "$1" in
  -v) echo "v24.0.0";;
  *) echo "24";;
esac
exit 0`,
  pnpm: `#!/usr/bin/env bash
echo "pnpm $*" >> "$FAKECALLS"
case "$1" in
  -v) echo "9.0.0";;
  *) exit 0;;
esac`,
  corepack: `#!/usr/bin/env bash
echo "corepack $*" >> "$FAKECALLS"
exit 0`,
  // npm: emulate a global install of the Claude CLI by dropping a `claude` stub next to itself.
  npm: `#!/usr/bin/env bash
echo "npm $*" >> "$FAKECALLS"
d="$(cd "$(dirname "$0")" && pwd)"
if [ "$1" = "install" ]; then
  printf '#!/usr/bin/env bash\\necho claude\\n' > "$d/claude"
  chmod +x "$d/claude"
fi
exit 0`,
};

describe("cloud-runner bootstrap.sh", () => {
  let sandbox: string;
  let binDir: string;
  let home: string;
  let callsFile: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), "pm-bootstrap-"));
    binDir = join(sandbox, "bin");
    home = join(sandbox, "home");
    callsFile = join(sandbox, "calls.log");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    for (const [name, body] of Object.entries(FAKES)) {
      writeFileSync(join(binDir, name), body, { mode: 0o755 });
    }
    writeFileSync(callsFile, "");
    env = {
      // Fakes first; real coreutils (uname, mkdir, grep, env, dirname) from the system dirs.
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: home,
      FAKECALLS: callsFile,
      // Install gitleaks into the writable sandbox, skip the repo clone, keep Ollama off.
      PM_BOOTSTRAP_GITLEAKS_DIR: binDir,
      PM_BOOTSTRAP_CLONE: "0",
    };
  });

  afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

  const runBootstrap = () => spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });

  it.runIf(process.platform !== "win32")(
    "provisions a clean box, then is a no-op on re-run (idempotent)",
    () => {
      // Run 1: clean box — installs happen.
      const first = runBootstrap();
      expect(first.status, first.stderr).toBe(0);
      expect(first.stderr).toContain("bootstrap complete");

      const firstCalls = readFileSync(callsFile, "utf8");
      // The two install paths exercised on a clean box.
      expect(firstCalls).toMatch(/npm install -g @anthropic-ai\/claude-code/);
      expect(firstCalls).toMatch(/tar /); // gitleaks extraction
      expect(firstCalls).toMatch(/curl /); // gitleaks download

      // The install steps actually produced the tools.
      expect(() => readFileSync(join(binDir, "gitleaks"))).not.toThrow();
      expect(() => readFileSync(join(binDir, "claude"))).not.toThrow();

      // Run 2: already provisioned — no install command may run.
      writeFileSync(callsFile, "");
      const second = runBootstrap();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stderr).toContain("bootstrap complete");

      const secondCalls = readFileSync(callsFile, "utf8");
      expect(secondCalls).not.toMatch(/npm install/);
      expect(secondCalls).not.toMatch(/\btar /);
      expect(secondCalls).not.toMatch(/\bcurl /);
      expect(secondCalls).not.toMatch(/apt-get install/);
      // Idempotent: the second run reports every component as already present.
      expect(second.stderr).toMatch(/gitleaks .*present/);
      expect(second.stderr).toMatch(/claude CLI present/);
    },
  );
});
