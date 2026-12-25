/**
 * Process-wide count of in-flight coding runs (PM-40). The local model's memory guard refuses
 * to load while any are active — a `claude -p` coding run already pushes this Mac into swap
 * (PM-31), so a concurrent model load is never worth the risk. Wired into supervisor.ts around
 * each run's executor call.
 */
let active = 0;

/** Call when a coding run starts; call the returned function exactly once when it ends. */
export function beginCodingRun(): () => void {
  active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
  };
}

export function isCodingRunActive(): boolean {
  return active > 0;
}

/** Test-only: reset the counter between tests. */
export function resetActiveCodingRunsForTests(): void {
  active = 0;
}
