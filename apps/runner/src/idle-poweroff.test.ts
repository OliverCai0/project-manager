/**
 * PM-60 acceptance: idle auto-poweroff triggers after the configured idle window — with a fake
 * clock, so no real time passes and nothing is actually powered off.
 */
import { describe, expect, it, vi } from "vitest";
import { IdlePowerOff } from "./idle-poweroff";
import type { Logger } from "./types";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** Clock we can advance by hand. */
function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const THIRTY_MIN = 30 * 60_000;

describe("IdlePowerOff", () => {
  it("powers off once idle for the full window", async () => {
    const clock = fakeClock();
    const powerOff = vi.fn(async () => {});
    const idle = new IdlePowerOff({ idleMs: THIRTY_MIN, powerOff, log: quiet, now: clock.now });

    // Just under the window: still up.
    clock.advance(THIRTY_MIN - 1);
    expect(await idle.check(false)).toBe(false);
    expect(powerOff).not.toHaveBeenCalled();

    // Crossing the window: powers off.
    clock.advance(1);
    expect(await idle.check(false)).toBe(true);
    expect(powerOff).toHaveBeenCalledTimes(1);
  });

  it("resets the timer whenever a run is in flight", async () => {
    const clock = fakeClock();
    const powerOff = vi.fn(async () => {});
    const idle = new IdlePowerOff({ idleMs: THIRTY_MIN, powerOff, log: quiet, now: clock.now });

    // 29 minutes idle, then a busy tick resets the clock.
    clock.advance(THIRTY_MIN - 60_000);
    expect(await idle.check(false)).toBe(false);
    clock.advance(60_000);
    expect(await idle.check(true)).toBe(false); // busy → reset, no poweroff
    expect(idle.idleForMs()).toBe(0);

    // Now it must take another full window from here.
    clock.advance(THIRTY_MIN - 1);
    expect(await idle.check(false)).toBe(false);
    clock.advance(1);
    expect(await idle.check(false)).toBe(true);
    expect(powerOff).toHaveBeenCalledTimes(1);
  });

  it("fires poweroff at most once", async () => {
    const clock = fakeClock();
    const powerOff = vi.fn(async () => {});
    const idle = new IdlePowerOff({ idleMs: THIRTY_MIN, powerOff, log: quiet, now: clock.now });

    clock.advance(THIRTY_MIN);
    expect(await idle.check(false)).toBe(true);
    clock.advance(THIRTY_MIN);
    expect(await idle.check(false)).toBe(true); // still reports triggered…
    expect(powerOff).toHaveBeenCalledTimes(1); // …but never powers off twice
  });

  it("idleMs <= 0 disables poweroff entirely", async () => {
    const clock = fakeClock();
    const powerOff = vi.fn(async () => {});
    const idle = new IdlePowerOff({ idleMs: 0, powerOff, log: quiet, now: clock.now });
    clock.advance(10 * THIRTY_MIN);
    expect(await idle.check(false)).toBe(false);
    expect(powerOff).not.toHaveBeenCalled();
  });

  it("swallows a failing shutdown command (box is going down anyway)", async () => {
    const clock = fakeClock();
    const powerOff = vi.fn(async () => {
      throw new Error("shutdown: Operation not permitted");
    });
    const idle = new IdlePowerOff({ idleMs: THIRTY_MIN, powerOff, log: quiet, now: clock.now });
    clock.advance(THIRTY_MIN);
    expect(await idle.check(false)).toBe(true);
    expect(powerOff).toHaveBeenCalledTimes(1);
  });
});
