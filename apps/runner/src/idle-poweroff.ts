/**
 * Idle auto-poweroff for the cloud runner (PM-60).
 *
 * A GPU/cloud box is expensive to leave running. When it has had no work in flight for
 * `idleMs`, it powers itself off; the control plane will start a fresh instance when there is
 * work again. The clock and the poweroff action are injected so the window is unit-testable with
 * a fake clock and no real shutdown.
 *
 * Only armed in cloud mode (see `index.ts`): on the owner's Mac the daemon never powers anything
 * off.
 */

import type { Logger } from "./types";
import { exec } from "./workspace/exec";

export interface IdlePowerOffOptions {
  /** Power off once idle for at least this long. */
  idleMs: number;
  /** Performs the actual shutdown. Injected so tests never power anything off. */
  powerOff: () => Promise<void>;
  log: Logger;
  /** Injectable clock (ms). Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Tracks the idle window and fires `powerOff` exactly once. Call `check(busy)` on a cadence
 * (the runner does it every loop iteration): a busy tick resets the timer, and an idle tick that
 * crosses `idleMs` triggers the shutdown. After it fires, `check` always returns true so the
 * caller can stop its loop.
 */
export class IdlePowerOff {
  private readonly now: () => number;
  private lastActiveAt: number;
  private triggered = false;

  constructor(private readonly opts: IdlePowerOffOptions) {
    this.now = opts.now ?? Date.now;
    this.lastActiveAt = this.now();
  }

  /** Reset the idle timer (e.g. when a run is claimed). */
  markActive(): void {
    this.lastActiveAt = this.now();
  }

  /** Milliseconds the runner has been idle right now. */
  idleForMs(): number {
    return this.now() - this.lastActiveAt;
  }

  /**
   * One tick. `busy` = any work in flight. Returns true once poweroff has been triggered (now or
   * on an earlier tick); the caller should then stop claiming / exit.
   */
  async check(busy: boolean): Promise<boolean> {
    if (busy) {
      this.markActive();
      return false;
    }
    if (this.triggered) return true;
    if (this.opts.idleMs <= 0) return false;
    const idleFor = this.idleForMs();
    if (idleFor < this.opts.idleMs) return false;
    this.triggered = true;
    this.opts.log.info("idle auto-poweroff: no work for the idle window; powering off", {
      idleMs: this.opts.idleMs,
      idleForMs: idleFor,
    });
    try {
      await this.opts.powerOff();
    } catch (err) {
      this.opts.log.error("idle auto-poweroff: shutdown command failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }
}

/**
 * Real poweroff: runs the configured shutdown command (default `sudo shutdown -h now`). The box
 * is going down, so a non-zero exit is only logged. Override with PM_POWEROFF_CMD (space-split,
 * no shell) when the instance uses a different mechanism.
 */
export function shutdownPowerOff(log: Logger): () => Promise<void> {
  return async () => {
    const parts = (process.env.PM_POWEROFF_CMD ?? "sudo shutdown -h now").split(/\s+/).filter(Boolean);
    const [cmd, ...args] = parts;
    if (!cmd) return;
    log.info("executing poweroff", { cmd, args });
    await exec(cmd, args, { cwd: process.cwd(), timeoutMs: 30_000 }).catch((err) => {
      log.error("poweroff command threw", { error: err instanceof Error ? err.message : String(err) });
      return undefined;
    });
  };
}
