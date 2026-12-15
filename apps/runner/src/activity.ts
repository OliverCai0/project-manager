/**
 * Tracks in-flight coding runs (PM-40). The local-model memory guard refuses to load a model
 * while any coding run is active: agent runs already push this machine close to its memory
 * limit (PM-31), and a 2–4 GB model on top would swap or crash the run.
 */
let active = 0;

export const codingRuns = {
  /** Mark a coding run as started; call the returned function exactly once when it ends. */
  begin(): () => void {
    active++;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        active--;
      }
    };
  },
  count(): number {
    return active;
  },
};
