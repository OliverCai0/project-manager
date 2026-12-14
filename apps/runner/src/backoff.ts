/** Exponential backoff with jitter: 2s, 4s, 8s … capped at `maxMs`. */
export function backoffDelay(
  failures: number,
  baseMs = 2000,
  maxMs = 5 * 60_000,
  rand = Math.random,
): number {
  if (failures <= 0) return 0;
  const exp = Math.min(maxMs, baseMs * 2 ** (failures - 1));
  // ±20% jitter so multiple runners don't thunder in lockstep
  return Math.round(exp * (0.8 + rand() * 0.4));
}

/** Sleep that resolves early when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
