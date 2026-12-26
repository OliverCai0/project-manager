import type { Comment, Issue, IssueDraft, RunWithIssue } from "@pm/sdk";
import { describe, expect, it } from "vitest";
import {
  buildDigestComment,
  capNewIssues,
  computeDigest,
  DIGEST_MARKER,
  type DirectorPlan,
  dedupeNewIssues,
  findEpicIssue,
  hasDigestForToday,
  normalizeTitle,
  resolveDependencyRef,
  runDirectorLoop,
  runDirectorOnce,
} from "./director";
import type { Logger, RunnerApi } from "./types";

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const issue = (over: Partial<Issue>): Issue =>
  ({
    id: over.ref ?? "id",
    ref: "PM-1",
    appId: "app",
    appKey: "PM",
    number: 1,
    title: "Untitled",
    description: null,
    acceptanceCriteria: null,
    state: "todo",
    priority: 3,
    riskLevel: "low",
    labels: [],
    parentId: null,
    assignee: null,
    attemptCount: 0,
    createdBy: "agent:director",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  }) as Issue;

const draft = (over: Partial<IssueDraft>): IssueDraft => ({
  title: "Untitled",
  description: "A thing to do.",
  acceptanceCriteria: ["It works"],
  priority: 3,
  riskLevel: "low",
  labels: [],
  dependencies: [],
  ...over,
});

describe("normalizeTitle / dedupeNewIssues", () => {
  it("treats case, whitespace and trailing punctuation as the same title", () => {
    expect(normalizeTitle("  Add   Dark Mode!! ")).toBe("add dark mode");
    expect(normalizeTitle("Add Dark Mode")).toBe(normalizeTitle("  add dark mode.  "));
  });

  it("drops a proposed issue whose title already exists on the board, in any state", () => {
    const existing = ["Add dark mode", "Fix login bug"];
    const proposed = [draft({ title: "add dark mode." }), draft({ title: "Write onboarding docs" })];
    const kept = dedupeNewIssues(existing, proposed);
    expect(kept.map((d) => d.title)).toEqual(["Write onboarding docs"]);
  });

  it("drops duplicates within the same proposed batch", () => {
    const proposed = [draft({ title: "Ship feature X" }), draft({ title: "ship feature x" })];
    expect(dedupeNewIssues([], proposed)).toHaveLength(1);
  });
});

describe("capNewIssues", () => {
  it("never returns more than max, and returns none when max is 0", () => {
    const drafts = [draft({ title: "A" }), draft({ title: "B" }), draft({ title: "C" })];
    expect(capNewIssues(drafts, 2).map((d) => d.title)).toEqual(["A", "B"]);
    expect(capNewIssues(drafts, 0)).toEqual([]);
  });
});

describe("findEpicIssue", () => {
  it("prefers an explicit ref", () => {
    const issues = [issue({ ref: "PM-1", labels: ["epic"] }), issue({ ref: "PM-2" })];
    expect(findEpicIssue(issues, "PM-2")?.ref).toBe("PM-2");
  });

  it("falls back to the open issue labeled epic, preferring it over a done/cancelled one", () => {
    const done = issue({ ref: "PM-1", labels: ["epic"], state: "done" });
    const open = issue({ ref: "PM-2", labels: ["epic"], state: "todo" });
    expect(findEpicIssue([done, open])?.ref).toBe("PM-2");
  });

  it("returns null when nothing is labeled epic", () => {
    expect(findEpicIssue([issue({ ref: "PM-1" })])).toBeNull();
  });
});

describe("resolveDependencyRef", () => {
  const issues = [issue({ ref: "PM-12", title: "Build the thing" }), issue({ ref: "PM-13", title: "Other" })];
  it("matches an exact ref", () => {
    expect(resolveDependencyRef(issues, "PM-12")?.ref).toBe("PM-12");
  });
  it("matches an exact case-insensitive title", () => {
    expect(resolveDependencyRef(issues, "build the thing")?.ref).toBe("PM-12");
  });
  it("returns null when nothing matches", () => {
    expect(resolveDependencyRef(issues, "PM-99")).toBeNull();
    expect(resolveDependencyRef(issues, "nonexistent title")).toBeNull();
  });
});

describe("computeDigest", () => {
  const NOW = 1_766_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  it("lists shipped from succeeded runs within the window, blocked issues, and needs-owner labels", () => {
    const issues = [
      issue({ ref: "PM-1", state: "blocked", attemptCount: 3 }),
      issue({ ref: "PM-2", labels: ["needs-owner"] }),
      issue({ ref: "PM-3", state: "in_progress" }),
    ];
    const runs: Partial<RunWithIssue>[] = [
      {
        issueRef: "PM-10",
        issueTitle: "Shipped recently",
        status: "succeeded",
        finishedAt: new Date(NOW - 1000).toISOString(),
      },
      {
        issueRef: "PM-11",
        issueTitle: "Shipped long ago",
        status: "succeeded",
        finishedAt: new Date(NOW - 10 * DAY).toISOString(),
      },
      {
        issueRef: "PM-12",
        issueTitle: "Still failing",
        status: "failed",
        finishedAt: new Date(NOW - 1000).toISOString(),
      },
    ];
    const digest = computeDigest(issues, runs as RunWithIssue[], { now: NOW, windowMs: DAY });
    expect(digest.shipped).toEqual(["PM-10: Shipped recently"]);
    expect(digest.blocked).toEqual(["PM-1: Untitled (attempt 3)"]);
    expect(digest.needsOwner).toEqual(["PM-2: Untitled"]);
  });

  it("dedupes shipped by issue ref (keeps the first/most-recent occurrence)", () => {
    const runs: Partial<RunWithIssue>[] = [
      {
        issueRef: "PM-10",
        issueTitle: "T",
        status: "succeeded",
        finishedAt: new Date(NOW - 10).toISOString(),
      },
      {
        issueRef: "PM-10",
        issueTitle: "T",
        status: "succeeded",
        finishedAt: new Date(NOW - 20).toISOString(),
      },
    ];
    const digest = computeDigest([], runs as RunWithIssue[], { now: NOW, windowMs: DAY });
    expect(digest.shipped).toEqual(["PM-10: T"]);
  });
});

describe("buildDigestComment / hasDigestForToday", () => {
  const NOW = 1_766_000_000_000;

  it("renders all three sections, with a placeholder for empty ones", () => {
    const body = buildDigestComment({ shipped: ["PM-1: A"], blocked: [], needsOwner: [] }, NOW);
    expect(body).toContain(DIGEST_MARKER);
    expect(body).toContain("### Shipped\n- PM-1: A");
    expect(body).toContain("### Blocked\n_none_");
    expect(body).toContain("### Needs owner\n_none_");
  });

  it("recognizes a digest already posted today, and not one from a different day or without the marker", () => {
    const today = buildDigestComment({ shipped: [], blocked: [], needsOwner: [] }, NOW);
    const YESTERDAY = NOW - 24 * 60 * 60 * 1000;
    const yesterday = buildDigestComment({ shipped: [], blocked: [], needsOwner: [] }, YESTERDAY);
    expect(hasDigestForToday([{ body: today }], NOW)).toBe(true);
    expect(hasDigestForToday([{ body: yesterday }], NOW)).toBe(false);
    expect(hasDigestForToday([{ body: "some unrelated comment" }], NOW)).toBe(false);
  });
});

function fakeApi(over: Partial<RunnerApi> = {}): RunnerApi {
  let seq = 0;
  return {
    listIssues: async () => [],
    listRuns: async () => [],
    listComments: async () => [],
    createIssue: async (_appKey: string, input: Record<string, unknown>) =>
      issue({ ref: `PM-${100 + seq++}`, title: input.title as string }),
    addDependency: async () => ({ blockedBy: [] }),
    updateIssue: async (ref: string, input: Record<string, unknown>) =>
      issue({ ref, priority: input.priority as number }),
    addComment: async () => ({ id: "c", issueId: "i", author: "agent:director", body: "", createdAt: "" }),
    // biome-ignore lint/suspicious/noExplicitAny: not exercised by these tests
    ...(over as any),
  } as RunnerApi;
}

const NOW = 1_766_000_000_000;

describe("runDirectorOnce", () => {
  it("creates deduped, capped new issues and resolves their dependencies, never calling createIssue for a duplicate", async () => {
    const existing = [issue({ ref: "PM-1", title: "Build the thing" })];
    const created: string[] = [];
    const dependencies: { ref: string; blockedByRef: string }[] = [];
    const api = fakeApi({
      listIssues: async () => existing,
      createIssue: async (_appKey, input) => {
        const i = issue({ ref: `PM-${10 + created.length}`, title: input.title as string });
        created.push(i.ref);
        return i;
      },
      addDependency: async (ref, blockedByRef) => {
        dependencies.push({ ref, blockedByRef });
        return { blockedBy: [] };
      },
    });
    const plan: DirectorPlan = {
      newIssues: [
        draft({ title: "build the thing." }), // duplicate of PM-1 — must be skipped
        draft({ title: "Add token UI", dependencies: ["PM-1"] }),
        draft({ title: "Document token UI" }),
        draft({ title: "One too many" }), // beyond the cap of 2
      ],
      reprioritizations: [],
    };

    const result = await runDirectorOnce({
      api,
      appKey: "PM",
      plan: async () => plan,
      maxNewIssuesPerRun: 2,
      now: NOW,
      log: quiet,
    });

    expect(created).toEqual(["PM-10", "PM-11"]);
    expect(result.createdRefs).toEqual(["PM-10", "PM-11"]);
    expect(result.skippedDuplicates).toBe(1);
    expect(dependencies).toEqual([{ ref: "PM-10", blockedByRef: "PM-1" }]);
  });

  it("only re-prioritizes issues that still exist on the board", async () => {
    const existing = [issue({ ref: "PM-1" }), issue({ ref: "PM-2" })];
    const updated: { ref: string; priority: number }[] = [];
    const api = fakeApi({
      listIssues: async () => existing,
      updateIssue: async (ref, input) => {
        updated.push({ ref, priority: input.priority as number });
        return issue({ ref });
      },
    });

    const result = await runDirectorOnce({
      api,
      appKey: "PM",
      plan: async () => ({
        newIssues: [],
        reprioritizations: [
          { ref: "PM-2", priority: 1 },
          { ref: "PM-999", priority: 0 }, // doesn't exist — ignored
        ],
      }),
      maxNewIssuesPerRun: 3,
      now: NOW,
      log: quiet,
    });

    expect(updated).toEqual([{ ref: "PM-2", priority: 1 }]);
    expect(result.reprioritizedRefs).toEqual(["PM-2"]);
  });

  it("posts the digest on the MVP epic once, and skips a second run the same day", async () => {
    const epic = issue({ ref: "PM-5", labels: ["epic"], title: "MVP" });
    const comments: Comment[] = [];
    const api = fakeApi({
      listIssues: async () => [epic],
      listComments: async () => comments,
      addComment: async (_ref, input) => {
        const c: Comment = {
          id: "c",
          issueId: epic.id,
          author: "agent:director",
          body: input.body,
          createdAt: "",
        };
        comments.push(c);
        return c;
      },
    });
    const plan: DirectorPlan = { newIssues: [], reprioritizations: [] };

    const first = await runDirectorOnce({
      api,
      appKey: "PM",
      plan: async () => plan,
      maxNewIssuesPerRun: 3,
      now: NOW,
      log: quiet,
    });
    expect(first.digestPosted).toBe(true);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(DIGEST_MARKER);

    const second = await runDirectorOnce({
      api,
      appKey: "PM",
      plan: async () => plan,
      maxNewIssuesPerRun: 3,
      now: NOW + 1000,
      log: quiet,
    });
    expect(second.digestPosted).toBe(false);
    expect(comments).toHaveLength(1); // no second comment posted the same day
  });

  it("still posts the digest when planning fails", async () => {
    const epic = issue({ ref: "PM-5", labels: ["epic"] });
    const comments: Comment[] = [];
    const api = fakeApi({
      listIssues: async () => [epic],
      listComments: async () => comments,
      addComment: async (_ref, input) => {
        const c: Comment = {
          id: "c",
          issueId: epic.id,
          author: "agent:director",
          body: input.body,
          createdAt: "",
        };
        comments.push(c);
        return c;
      },
    });

    const result = await runDirectorOnce({
      api,
      appKey: "PM",
      plan: async () => {
        throw new Error("claude is down");
      },
      maxNewIssuesPerRun: 3,
      now: NOW,
      log: quiet,
    });

    expect(result.createdRefs).toEqual([]);
    expect(result.digestPosted).toBe(true);
  });
});

describe("runDirectorLoop", () => {
  it("ticks repeatedly and keeps running when a run fails", async () => {
    const controller = new AbortController();
    let ticks = 0;
    const run = async () => {
      ticks++;
      if (ticks === 2) throw new Error("API unavailable");
      if (ticks >= 3) controller.abort();
      return { createdRefs: [], reprioritizedRefs: [], digestPosted: false, skippedDuplicates: 0 };
    };

    await runDirectorLoop({ intervalMs: 0, signal: controller.signal, log: quiet, run });

    expect(ticks).toBe(3);
  });
});
