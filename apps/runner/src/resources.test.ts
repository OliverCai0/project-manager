import { describe, expect, it } from "vitest";
import {
  collectResourceStats,
  memoryProblem,
  parseSwapUsedBytes,
  parseVmStatAvailable,
  RESOURCE_LIMIT_ENV,
} from "./resources";

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     8614.
Pages active:                                 323683.
Pages inactive:                               323518.
Pages speculative:                             11609.
Pages throttled:                                   0.
Pages purgeable:                                1000.`;

const SWAP_USAGE = "vm.swapusage: total = 2048.00M  used = 743.73M  free = 1304.27M  (encrypted)";

describe("resources", () => {
  it("parses vm_stat into available bytes (free + inactive + speculative + purgeable)", () => {
    expect(parseVmStatAvailable(VM_STAT)).toBe((8614 + 323518 + 11609 + 1000) * 16384);
    expect(parseVmStatAvailable("garbage")).toBeNull();
  });

  it("parses sysctl vm.swapusage into used bytes", () => {
    expect(parseSwapUsedBytes(SWAP_USAGE)).toBe(Math.round(743.73 * 1024 ** 2));
    expect(parseSwapUsedBytes("garbage")).toBeNull();
  });

  it("reports a problem below the threshold, none above it, and can be disabled", async () => {
    const gb = 1024 ** 3;
    expect(await memoryProblem(6, async () => 2 * gb)).toContain("only 2.0 GB");
    expect(await memoryProblem(6, async () => 10 * gb)).toBeNull();
    expect(await memoryProblem(0, async () => 0)).toBeNull();
  });

  it("collects memory, swap, load average and cpu count from fake vm_stat/sysctl/loadavg (PM-36)", async () => {
    const stats = await collectResourceStats({
      availableMemoryBytes: async () => parseVmStatAvailable(VM_STAT) ?? 0,
      swapUsedBytes: async () => parseSwapUsedBytes(SWAP_USAGE),
      loadAvg: () => [1.5, 2.25, 3.0],
      cpuCount: () => 8,
    });
    expect(stats).toEqual({
      availableMemoryBytes: (8614 + 323518 + 11609 + 1000) * 16384,
      swapUsedBytes: Math.round(743.73 * 1024 ** 2),
      loadAvg: [1.5, 2.25, 3.0],
      cpuCount: 8,
    });
  });

  it("caps parallelism and heap for child processes", () => {
    expect(RESOURCE_LIMIT_ENV).toMatchObject({ TURBO_CONCURRENCY: "2", VITEST_MAX_WORKERS: "2" });
    expect(RESOURCE_LIMIT_ENV.NODE_OPTIONS).toContain("--max-old-space-size=");
  });
});
