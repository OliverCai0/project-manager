import { describe, expect, it } from "vitest";
import { isRunActive, lastEventId, mergeEvents, type RunEventDto, runStreamPath } from "./run-stream";

const ev = (id: number, message = `m${id}`): RunEventDto => ({
  id,
  runId: "r1",
  type: "log",
  message,
  data: null,
  createdAt: "2026-12-14T00:00:00.000Z",
});

describe("mergeEvents", () => {
  it("appends new events in order", () => {
    const merged = mergeEvents([ev(1), ev(2)], [ev(3), ev(4)]);
    expect(merged.map((e) => e.id)).toEqual([1, 2, 3, 4]);
  });

  it("dedupes redelivered events after a reconnect", () => {
    const existing = [ev(1), ev(2), ev(3)];
    const merged = mergeEvents(existing, [ev(2), ev(3), ev(4)]);
    expect(merged.map((e) => e.id)).toEqual([1, 2, 3, 4]);
  });

  it("returns the same array when nothing is new (no spurious re-renders)", () => {
    const existing = [ev(1), ev(2)];
    expect(mergeEvents(existing, [ev(1)])).toBe(existing);
    expect(mergeEvents(existing, [])).toBe(existing);
  });

  it("sorts out-of-order arrivals by id", () => {
    const merged = mergeEvents([ev(5)], [ev(3), ev(7)]);
    expect(merged.map((e) => e.id)).toEqual([3, 5, 7]);
  });
});

describe("stream resume helpers", () => {
  it("resumes from the last known event id, or 0 for an empty timeline", () => {
    expect(lastEventId([])).toBe(0);
    expect(lastEventId([ev(1), ev(9)])).toBe(9);
    expect(runStreamPath("abc", 9)).toBe("/api/v1/runs/abc/events/stream?after=9");
  });

  it("knows which run statuses are still streaming", () => {
    expect(isRunActive("claimed")).toBe(true);
    expect(isRunActive("running")).toBe(true);
    for (const s of ["succeeded", "failed", "cancelled", "expired"] as const) {
      expect(isRunActive(s)).toBe(false);
    }
  });
});
