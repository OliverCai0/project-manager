/**
 * Resource limits for agent runs (PM-31). A single run used to fan out into ~6 tsc processes,
 * vitest workers on every core (each booting PGlite), a Next build, Next + Chromium for E2E —
 * several times per run — which pushed a 24 GB Mac 12 GB into swap and crashed Docker.
 */
import { execFile } from "node:child_process";
import { freemem } from "node:os";

/** Applied to every validation and agent subprocess. */
export const RESOURCE_LIMIT_ENV = {
  /** Read by the root `typecheck`/`test`/`build` scripts (`turbo run … --concurrency`). */
  TURBO_CONCURRENCY: "2",
  /** Read by every vitest.config.ts (`maxWorkers`). */
  VITEST_MAX_WORKERS: "2",
  /** Cap each Node process's heap so one runaway can't eat the machine. */
  NODE_OPTIONS: "--max-old-space-size=3072",
} as const;

/** Parse `vm_stat` output into bytes the OS can hand out without swapping. */
export function parseVmStatAvailable(out: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  if (!pageSize) return null;
  const pages = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
  // free + inactive + speculative + purgeable ≈ memory available without pressure
  const available =
    pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable");
  return available * pageSize;
}

export function availableMemoryBytes(): Promise<number> {
  if (process.platform !== "darwin") return Promise.resolve(freemem());
  return new Promise((resolve) => {
    execFile("vm_stat", (err, stdout) => resolve((!err && parseVmStatAvailable(stdout)) || freemem()));
  });
}

const GB = 1024 ** 3;

/** Returns a reason not to start a run, or null. */
export async function memoryProblem(
  minAvailableGb: number,
  measure: () => Promise<number> = availableMemoryBytes,
): Promise<string | null> {
  if (minAvailableGb <= 0) return null;
  const available = await measure();
  return available < minAvailableGb * GB
    ? `only ${(available / GB).toFixed(1)} GB memory available (< ${minAvailableGb} GB); waiting before claiming`
    : null;
}
