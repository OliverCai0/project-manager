import { createApi } from "@pm/api";
import { apiTokens, generateToken, runs } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { type Issue, PmClient, type Run } from "@pm/sdk";
import { describe, expect, it, vi } from "vitest";
import { backoffDelay } from "./backoff";
import type { RunnerConfig } from "./config";
import { IdlePowerOff } from "./idle-poweroff";
import { runRunner } from "./runner";
import type { Executor, Logger, RunnerApi } from "./types";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const config = (over: Partial<RunnerConfig> = {}): RunnerConfig => ({
  apiUrl: "http://test.local",
  token: "t",
  agentToken: "",
  name: "test-runner",
  hostname: "test",
  appKeys: ["TT"],
  agent: "agent:worker",
  repos: {},
  workRoot: "/tmp/none",
  maxConcurrent: 1,
  minAvailableGb: 0,
  pollIntervalMs: 5,
  heartbeatIntervalMs: 10,
  executor: "test",
  autoMerge: false,
  maxOpenPrs: 4,
  previewSweepIntervalMs: 0,
  prKeeperIntervalMs: 0,
  vercelProject: "",
  vercelTeam: "",
  selfUpdateIntervalMs: 0,
  version: "0",
  chatEnabled: false,
  ollamaUrl: "",
  chatPollActiveMs: 1500,
  chatPollIdleMs: 20_000,
  chatMcpToken: "",
  directorIntervalMs: 0,
  directorMaxNewIssuesPerRun: 3,
  directorEpicRef: "",
  cloudMode: false,
  idleShutdownMinutes: 30,
  ssmParams: { runnerToken: "", claudeOauth: "", agentToken: "", chatMcpToken: "", gitPushToken: "" },
  githubIdentity: "",
  ...over,
});

// Avoids spawning real vm_stat/sysctl (PM-36); tests that care about the payload override this.
const fakeStats = async () => ({
  availableMemoryBytes: 8 * 1024 ** 3,
  loadAvg: [0, 0, 0] as [number, number, number],
  cpuCount: 4,
});

const fakeRun = (id: string): Run =>
  ({ id, attempt: 1, status: "claimed", agent: "agent:worker" }) as unknown as Run;
const fakeIssue = (ref: string): Issue => ({ ref, title: ref }) as unknown as Issue;

function fakeApi(over: Partial<RunnerApi> = {}): RunnerApi & { calls: string[] } {
  const calls: string[] = [];
  const api = {
    calls,
    runnerHeartbeat: vi.fn(async () => {
      calls.push("runnerHeartbeat");
      return { runner: {}, paused: false };
    }),
    claimRun: vi.fn(async () => {
      calls.push("claimRun");
      return { run: null, issue: null, paused: false };
    }),
    heartbeatRun: vi.fn(async () => {
      calls.push("heartbeatRun");
      return { run: fakeRun("r"), continue: true, paused: false };
    }),
    appendRunEvents: vi.fn(async (_id: string, events: unknown[]) => {
      calls.push(`events:${events.length}`);
      return { appended: events.length };
    }),
    finishRun: vi.fn(async (_id: string, input: { status: string }) => {
      calls.push(`finish:${input.status}`);
      return fakeRun("r");
    }),
    updateIssue: vi.fn(async () => {
      calls.push("updateIssue");
      return fakeIssue("T-1");
    }),
    listComments: vi.fn(async () => []),
    addComment: vi.fn(async () => {
      calls.push("addComment");
      return {} as never;
    }),
    ...over,
  };
  return api as unknown as RunnerApi & { calls: string[] };
}

describe("backoff", () => {
  it("grows exponentially with jitter and caps", () => {
    const mid = () => 0.5;
    expect(backoffDelay(0)).toBe(0);
    expect(backoffDelay(1, 2000, 300_000, mid)).toBe(2000);
    expect(backoffDelay(3, 2000, 300_000, mid)).toBe(8000);
    expect(backoffDelay(50, 2000, 300_000, mid)).toBe(300_000);
  });
});

describe("runner loop (fake API)", () => {
  it("claims, executes, finishes and moves the issue to review", async () => {
    let claimed = false;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        if (claimed) return { run: null, issue: null, paused: false };
        claimed = true;
        return { run: fakeRun("r1"), issue: fakeIssue("T-1"), paused: false };
      }) as never,
    });
    const executor: Executor = async (ctx) => {
      ctx.emit({ type: "log", message: "working" });
      ctx.setBranch("agent/t-1");
      return { status: "succeeded", prUrl: "https://github.com/o/r/pull/9", summary: "did it" };
    };
    const stats = await runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
    });
    expect(stats.finished).toEqual({ succeeded: 1 });
    expect(api.finishRun).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ status: "succeeded", branch: "agent/t-1" }),
    );
    expect(api.updateIssue).toHaveBeenCalledWith("T-1", { state: "in_review" });
    expect(api.calls.some((c) => c.startsWith("events:"))).toBe(true);
  });

  it("does not claim when resources are short (e.g. low memory), and resumes when they recover", async () => {
    let low = true;
    const api = fakeApi();
    const warnings: string[] = [];
    await runRunner({
      config: config(),
      api,
      executor: (async () => ({ status: "succeeded" })) as unknown as Executor,
      log: { ...quiet, warn: (m) => warnings.push(m) },
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
      resourceCheck: async () => {
        const r = low ? "only 2.0 GB memory available" : null;
        low = false;
        return r;
      },
    });
    expect(warnings.filter((w) => w.includes("not claiming"))).toHaveLength(1);
    expect(api.claimRun).toHaveBeenCalledTimes(2); // skipped only the low-memory iteration
  });

  it("reports a new gate problem as a structured event with the next heartbeat (PM-57)", async () => {
    let low = true;
    const api = fakeApi();
    await runRunner({
      config: config(),
      api,
      executor: (async () => ({ status: "succeeded" })) as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
      resourceCheck: async () => {
        const r = low ? "only 2.0 GB memory available" : null;
        low = false;
        return r;
      },
    });
    // iteration 1 reports no events yet (the problem is discovered after it heartbeats).
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(1, expect.objectContaining({ events: undefined }));
    // iteration 2 reports the gate problem discovered during iteration 1, once.
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        events: [{ type: "gate", message: "only 2.0 GB memory available" }],
      }),
    );
    // iteration 3: no new (changed) problem to report.
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(3, expect.objectContaining({ events: undefined }));
  });

  it("does not claim while open agent PRs are at the cap, logs it once, and resumes below it", async () => {
    let iteration = 0;
    const api = fakeApi();
    const warnings: string[] = [];
    await runRunner({
      config: config(),
      api,
      executor: (async () => ({ status: "succeeded" })) as unknown as Executor,
      log: { ...quiet, warn: (m) => warnings.push(m) },
      signal: new AbortController().signal,
      maxIterations: 4,
      collectStats: fakeStats,
      resourceCheck: async () => null,
      // backlog at the cap for two iterations, then a PR gets merged and it drains below it
      openPrCheck: async () =>
        ++iteration <= 2 ? "4 open agent PRs ≥ cap 4 (PM_MAX_OPEN_PRS); waiting" : null,
    });
    expect(api.claimRun).toHaveBeenCalledTimes(2); // only after the backlog drained
    expect(warnings.filter((w) => w.includes("not claiming"))).toHaveLength(1); // not re-logged while unchanged
  });

  it("sends resource stats and active run count with every heartbeat (PM-36)", async () => {
    let claimed = false;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        if (claimed) return { run: null, issue: null, paused: false };
        claimed = true;
        return { run: fakeRun("r1"), issue: fakeIssue("T-1"), paused: false };
      }) as never,
    });
    // Resolves well after the second heartbeat (pollIntervalMs: 5), so it's still "in flight" then.
    const executor: Executor = () =>
      new Promise((resolve) => setTimeout(() => resolve({ status: "succeeded" }), 50));
    await runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 2,
      collectStats: async () => ({
        availableMemoryBytes: 4 * 1024 ** 3,
        swapUsedBytes: 512 * 1024 ** 2,
        loadAvg: [1.1, 1.2, 1.3],
        cpuCount: 8,
      }),
    });
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        stats: {
          availableMemoryBytes: 4 * 1024 ** 3,
          swapUsedBytes: 512 * 1024 ** 2,
          loadAvg: [1.1, 1.2, 1.3],
          cpuCount: 8,
          activeRuns: 0,
        },
        lastPreflightProblem: null,
      }),
    );
    // The second heartbeat happens once a run is in flight.
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ stats: expect.objectContaining({ activeRuns: 1 }) }),
    );
  });

  it("reports the last preflight problem with the next heartbeat (PM-36)", async () => {
    const api = fakeApi();
    let preflightCalls = 0;
    const executor = vi.fn() as unknown as Executor;
    (executor as Executor & { preflight?: () => Promise<string | null> }).preflight = vi.fn(async () =>
      ++preflightCalls === 1 ? "claude CLI not logged in" : null,
    );
    await runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
      resourceCheck: async () => null,
    });
    // iteration 1: heartbeat sent before preflight runs, so it still reports null.
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ lastPreflightProblem: null }),
    );
    // iteration 2: reports the preflight failure observed during iteration 1.
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ lastPreflightProblem: "claude CLI not logged in" }),
    );
    // iteration 3: preflight recovered during iteration 2.
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ lastPreflightProblem: null }),
    );
  });

  it("does not claim while paused", async () => {
    const api = fakeApi({
      runnerHeartbeat: vi.fn(async () => ({ runner: {}, paused: true, reason: "owner" })) as never,
    });
    await runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
    });
    expect(api.claimRun).not.toHaveBeenCalled();
  });

  it("widens the reported gate problem to cover paused, not just executor preflight (PM-57)", async () => {
    const api = fakeApi({
      runnerHeartbeat: vi.fn(async () => ({ runner: {}, paused: true, reason: "owner" })) as never,
    });
    await runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 2,
      collectStats: fakeStats,
    });
    expect(api.runnerHeartbeat).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ lastPreflightProblem: "paused by owner" }),
    );
  });

  it("survives API outages with backoff and recovers", async () => {
    vi.useFakeTimers();
    let n = 0;
    const api = fakeApi({
      runnerHeartbeat: vi.fn(async () => {
        n++;
        if (n <= 3) throw new Error("ECONNREFUSED");
        return { runner: {}, paused: false };
      }) as never,
    });
    const done = runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 5,
      collectStats: fakeStats,
    });
    await vi.runAllTimersAsync();
    const stats = await done;
    vi.useRealTimers();
    expect(n).toBe(5);
    expect(stats.consecutiveFailures).toBe(0); // recovered
    expect(api.claimRun).toHaveBeenCalledTimes(2); // only on the successful iterations
  });

  it("aborts the executor when the lease is lost, and reports cancelled", async () => {
    let claimed = false;
    let sawAbort = false;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        if (claimed) return { run: null, issue: null, paused: false };
        claimed = true;
        return { run: fakeRun("r2"), issue: fakeIssue("T-2"), paused: false };
      }) as never,
      heartbeatRun: vi.fn(async (_id: string, input: { status?: string }) =>
        // first (start) heartbeat ok, then the lease is gone
        input.status === "running"
          ? { run: fakeRun("r2"), continue: true, paused: false }
          : { run: fakeRun("r2"), continue: false, paused: false },
      ) as never,
    });
    const executor: Executor = (ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          sawAbort = true;
          resolve({ status: "failed", error: "interrupted" });
        });
      });
    await runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 1,
      collectStats: fakeStats,
    });
    expect(sawAbort).toBe(true);
    expect(api.finishRun).toHaveBeenCalledWith("r2", expect.objectContaining({ status: "cancelled" }));
    expect(api.updateIssue).not.toHaveBeenCalled();
  });

  it("executor exceptions become failed runs (never crash the daemon)", async () => {
    let claimed = false;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        if (claimed) return { run: null, issue: null, paused: false };
        claimed = true;
        return { run: fakeRun("r3"), issue: fakeIssue("T-3"), paused: false };
      }) as never,
    });
    const stats = await runRunner({
      config: config(),
      api,
      executor: async () => {
        throw new Error("kaboom");
      },
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 2,
      collectStats: fakeStats,
    });
    expect(stats.finished).toEqual({ failed: 1 });
    expect(api.finishRun).toHaveBeenCalledWith(
      "r3",
      expect.objectContaining({ status: "failed", error: "kaboom" }),
    );
  });

  it("backs off claiming after an infra cancellation, re-checks memory, and resumes once healthy (PM-46)", async () => {
    vi.useFakeTimers();
    const claimTimestamps: number[] = [];
    let claims = 0;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        claimTimestamps.push(Date.now());
        claims++;
        if (claims > 2) return { run: null, issue: null, paused: false };
        return { run: fakeRun(`r${claims}`), issue: fakeIssue(`T-${claims}`), paused: false };
      }) as never,
    });
    let executorCalls = 0;
    const executor: Executor = async () => {
      executorCalls++;
      return executorCalls === 1
        ? { status: "cancelled", error: "agent error: API Error: Connection closed mid-response" }
        : { status: "succeeded" };
    };
    const resourceCheckTimestamps: number[] = [];
    const done = runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 40,
      collectStats: fakeStats,
      infraBackoffMs: { base: 20, max: 100 },
      resourceCheck: async () => {
        resourceCheckTimestamps.push(Date.now());
        return null;
      },
    });
    await vi.runAllTimersAsync();
    const stats = await done;
    vi.useRealTimers();

    expect(stats.finished).toMatchObject({ cancelled: 1, succeeded: 1 });
    expect(stats.consecutiveInfraCancels).toBe(0); // reset once a run succeeds again
    expect(claimTimestamps.length).toBeGreaterThanOrEqual(2);
    // The second claim only happens once the backoff window (base 20ms, ±20% jitter) has elapsed.
    const [first, second] = claimTimestamps;
    if (first === undefined || second === undefined) throw new Error("expected two claim timestamps");
    expect(second - first).toBeGreaterThanOrEqual(15);
    // Memory (PM-31) is re-checked on the iteration where the backoff elapses, not skipped.
    expect(resourceCheckTimestamps.length).toBeGreaterThanOrEqual(2);
  });

  it("does not back off after a non-infra cancellation (e.g. lost lease, shutdown)", async () => {
    vi.useFakeTimers();
    let claimed = false;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        if (claimed) return { run: null, issue: null, paused: false };
        claimed = true;
        return { run: fakeRun("r1"), issue: fakeIssue("T-1"), paused: false };
      }) as never,
    });
    const executor: Executor = async () => ({ status: "cancelled", error: "aborting run: lease lost" });
    const done = runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
      infraBackoffMs: { base: 20, max: 100 },
    });
    await vi.runAllTimersAsync();
    const stats = await done;
    vi.useRealTimers();
    expect(stats.finished).toEqual({ cancelled: 1 });
    expect(stats.consecutiveInfraCancels).toBe(0);
  });

  it("only self-updates when no run is in flight, and checks again once idle (PM-43)", async () => {
    let claimed = false;
    const api = fakeApi({
      claimRun: vi.fn(async () => {
        if (claimed) return { run: null, issue: null, paused: false };
        claimed = true;
        return { run: fakeRun("r1"), issue: fakeIssue("T-1"), paused: false };
      }) as never,
    });
    let running = false;
    const executor: Executor = () =>
      new Promise((resolve) => {
        running = true;
        setTimeout(() => {
          running = false;
          resolve({ status: "succeeded" });
        }, 30);
      });
    const checksWhileRunning: boolean[] = [];
    const stats = await runRunner({
      config: config({ pollIntervalMs: 5 }),
      api,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 15,
      collectStats: fakeStats,
      selfUpdate: async () => {
        checksWhileRunning.push(running);
        return false;
      },
    });
    expect(checksWhileRunning.length).toBeGreaterThanOrEqual(2); // before claiming, and again once idle
    expect(checksWhileRunning.every((wasRunning) => wasRunning === false)).toBe(true);
    expect(stats.claimed).toBe(1);
  });

  it("delivers a drain command via heartbeat, acknowledges it once, and gates claiming once applied (PM-57)", async () => {
    const acks: (string | undefined)[] = [];
    let pendingCommand: { type: string } | null = { type: "drain" };
    let draining = false;
    const api = fakeApi({
      runnerHeartbeat: vi.fn(async (input: { ack?: string }) => {
        acks.push(input.ack);
        if (input.ack === "drain") {
          draining = true;
          pendingCommand = null;
        }
        return { runner: {}, paused: false, draining, command: pendingCommand };
      }) as never,
    });
    await runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 4,
      collectStats: fakeStats,
    });
    // iteration 1: command delivered, not yet acked, draining not yet in effect (claim allowed).
    // iteration 2: the ack is sent; the server applies it and reports draining: true from then on.
    expect(acks).toEqual([undefined, "drain", undefined, undefined]);
    expect(api.claimRun).toHaveBeenCalledTimes(1);
  });

  it("restart command is acknowledged once, then the loop stops once idle (PM-57)", async () => {
    const acks: (string | undefined)[] = [];
    let pendingCommand: { type: string } | null = { type: "restart" };
    const api = fakeApi({
      runnerHeartbeat: vi.fn(async (input: { ack?: string }) => {
        acks.push(input.ack);
        if (input.ack === "restart") pendingCommand = null;
        return { runner: {}, paused: false, draining: false, command: pendingCommand };
      }) as never,
    });
    const stats = await runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 10,
      collectStats: fakeStats,
    });
    expect(acks).toEqual([undefined, "restart"]); // acked exactly once
    expect(api.claimRun).not.toHaveBeenCalled(); // never claims new work once a restart is requested
    expect(stats.restartRequested).toBe(true);
    expect(stats.iterations).toBe(3); // stops the iteration after the ack is confirmed sent
  });

  it("update_now command is acknowledged once and forces an immediate self-update check, bypassing the throttle (PM-57)", async () => {
    const acks: (string | undefined)[] = [];
    let pendingCommand: { type: string } | null = { type: "update_now" };
    const forceCalls: (boolean | undefined)[] = [];
    const api = fakeApi({
      runnerHeartbeat: vi.fn(async (input: { ack?: string }) => {
        acks.push(input.ack);
        if (input.ack === "update_now") pendingCommand = null;
        return { runner: {}, paused: false, draining: false, command: pendingCommand };
      }) as never,
    });
    await runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 3,
      collectStats: fakeStats,
      selfUpdate: async (force) => {
        forceCalls.push(force);
        return false;
      },
    });
    expect(acks).toEqual([undefined, "update_now", undefined]); // acked exactly once
    expect(forceCalls).toEqual([false, true, false]); // forced only on the iteration right after the command arrived
  });

  it("stops the loop and reports restartForUpdate when a self-update is applied (PM-43)", async () => {
    const api = fakeApi();
    const stats = await runRunner({
      config: config(),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 10,
      selfUpdate: async () => true,
    });
    expect(stats.restartForUpdate).toBe(true);
    expect(stats.iterations).toBe(1); // stopped before ever heartbeating/claiming on the old code
    expect(api.runnerHeartbeat).not.toHaveBeenCalled();
  });

  it("stops the loop and reports poweredOff when idle auto-poweroff fires (PM-60)", async () => {
    const api = fakeApi();
    const powerOff = vi.fn(async () => {});
    // Fake clock: construct at t=0, then advance past the idle window so the first idle tick fires.
    const clock = { t: 0 };
    const idle = new IdlePowerOff({ idleMs: 30 * 60_000, powerOff, log: quiet, now: () => clock.t });
    clock.t = 31 * 60_000;
    const stats = await runRunner({
      config: config({ cloudMode: true }),
      api,
      executor: vi.fn() as unknown as Executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 10,
      idlePowerOff: idle,
    });
    expect(stats.poweredOff).toBe(true);
    expect(powerOff).toHaveBeenCalledTimes(1);
    expect(stats.iterations).toBe(1); // stopped before heartbeating/claiming
    expect(api.runnerHeartbeat).not.toHaveBeenCalled();
  });

  it("shutdown cancels in-flight runs and stops", async () => {
    const shutdown = new AbortController();
    const api = fakeApi({
      claimRun: vi.fn(async () => ({ run: fakeRun("r4"), issue: fakeIssue("T-4"), paused: false })) as never,
    });
    const executor: Executor = (ctx) =>
      new Promise((resolve) => {
        setTimeout(() => shutdown.abort(), 5);
        ctx.signal.addEventListener("abort", () => resolve({ status: "succeeded" }));
      });
    const stats = await runRunner({
      config: config(),
      api,
      executor,
      log: quiet,
      signal: shutdown.signal,
      collectStats: fakeStats,
    });
    expect(stats.finished).toEqual({ cancelled: 1 });
    expect(api.finishRun).toHaveBeenCalledWith("r4", expect.objectContaining({ status: "cancelled" }));
  });
});

describe("runner loop against the real API (in-process)", () => {
  it("claims a real issue, streams events, finishes, and moves it to in_review", async () => {
    const { db, close } = await createTestDb();
    const server = createApi({ getDb: () => db });
    const mk = async (principal: string, scopes: string[]) => {
      const t = generateToken();
      await db
        .insert(apiTokens)
        .values({ name: principal, principal, tokenHash: t.hash, prefix: t.prefix, scopes });
      return new PmClient({
        baseUrl: "http://test.local",
        token: t.token,
        fetch: async (input, init) => server.request(input as string, init),
      });
    };
    const owner = await mk("user:owner", ["admin"]);
    const runnerClient = await mk("runner:test-runner", ["read", "write"]);

    await owner.createApp({ key: "TT", name: "TT" });
    const issue = await owner.createIssue("TT", { title: "Real loop", state: "todo" });

    let seenProfile: unknown;
    const executor: Executor = async (ctx) => {
      seenProfile = ctx.profile;
      ctx.emit({ type: "log", message: `working on ${ctx.issue.ref}` });
      return { status: "succeeded", summary: "all good", prUrl: "https://github.com/o/r/pull/1" };
    };
    const stats = await runRunner({
      config: config(),
      api: runnerClient,
      executor,
      log: quiet,
      signal: new AbortController().signal,
      maxIterations: 2,
      collectStats: fakeStats,
    });

    expect(stats.finished).toEqual({ succeeded: 1 });
    // PM-38: the claim resolved a profile, the executor saw it, and the run row records it
    expect(seenProfile).toMatchObject({ name: "default", model: "sonnet" });
    const [runRow] = await db.select().from(runs);
    expect(runRow).toMatchObject({ profile: "default", model: "sonnet" });
    const after = await owner.getIssue(issue.ref);
    expect(after).toMatchObject({ state: "in_review", assignee: "agent:worker" });
    const comments = await owner.listComments(issue.ref);
    expect(comments[0]?.body).toContain("https://github.com/o/r/pull/1");
    const activityTypes = (await owner.listActivity(issue.ref)).map((a) => a.type);
    expect(activityTypes).toEqual(
      expect.arrayContaining(["run.claimed", "run.succeeded", "issue.state_changed"]),
    );
    await close();
  });
});
