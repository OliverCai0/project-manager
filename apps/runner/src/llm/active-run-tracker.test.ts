import { afterEach, describe, expect, it } from "vitest";
import { beginCodingRun, isCodingRunActive, resetActiveCodingRunsForTests } from "./active-run-tracker";

describe("active-run-tracker", () => {
  afterEach(() => resetActiveCodingRunsForTests());

  it("is inactive until a run begins, active while any run is in flight", () => {
    expect(isCodingRunActive()).toBe(false);
    const releaseA = beginCodingRun();
    expect(isCodingRunActive()).toBe(true);
    const releaseB = beginCodingRun();
    expect(isCodingRunActive()).toBe(true);
    releaseA();
    expect(isCodingRunActive()).toBe(true);
    releaseB();
    expect(isCodingRunActive()).toBe(false);
  });

  it("release is idempotent", () => {
    const release = beginCodingRun();
    release();
    release();
    expect(isCodingRunActive()).toBe(false);
  });
});
