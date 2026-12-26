import { describe, expect, it } from "vitest";
import {
  type AgentProfileSpec,
  AppKey,
  CreateAgentProfileInput,
  CreateIssueInput,
  CreateProfileRuleInput,
  formatIssueRef,
  ListIssuesQuery,
  type ProfileRuleSpec,
  parseIssueRef,
  RUNNER_ONLINE_WINDOW_MS,
  RUNNER_STALE_WINDOW_MS,
  redactSecrets,
  resolveAgentProfile,
  runnerStatus,
} from "./index";

describe("issue refs", () => {
  it("round-trips", () => {
    expect(parseIssueRef(formatIssueRef("PM", 12))).toEqual({ appKey: "PM", number: 12 });
  });
  it("rejects malformed refs", () => {
    expect(parseIssueRef("pm-1")).toBeNull();
    expect(parseIssueRef("PM-")).toBeNull();
    expect(parseIssueRef("P-1")).toBeNull();
  });
});

describe("schemas", () => {
  it("validates app keys", () => {
    expect(AppKey.safeParse("PM").success).toBe(true);
    expect(AppKey.safeParse("pm").success).toBe(false);
    expect(AppKey.safeParse("1PM").success).toBe(false);
  });
  it("applies issue defaults", () => {
    const parsed = CreateIssueInput.parse({ title: "x" });
    expect(parsed).toMatchObject({ state: "backlog", priority: 0, riskLevel: "low", labels: [] });
  });
  it("parses comma-separated state filter", () => {
    expect(ListIssuesQuery.parse({ state: "todo,in_progress" }).state).toEqual(["todo", "in_progress"]);
    expect(ListIssuesQuery.safeParse({ state: "nope" }).success).toBe(false);
  });

  it("parses the issue filters from query-string shapes", () => {
    const parsed = ListIssuesQuery.parse({
      state: ["todo", "done,cancelled"], // repeated param, one comma-separated
      priority: "2",
      risk: "high",
      label: ["ui", "search"],
      assignee: "agent:alice",
      parent: "PM-1",
      q: "login page",
      limit: "10",
    });
    expect(parsed).toEqual({
      state: ["todo", "done", "cancelled"],
      priority: 2,
      risk: "high",
      label: ["ui", "search"],
      assignee: "agent:alice",
      parent: "PM-1",
      q: "login page",
      limit: 10,
    });
    expect(ListIssuesQuery.parse({ label: "ui, search" }).label).toEqual(["ui", "search"]);

    // blank params mean "not set" (a URL like ?state=&q= must not filter)
    const blank = ListIssuesQuery.parse({ state: "", priority: "", risk: "", label: "", q: "" });
    expect(blank).toEqual({ limit: 50 });

    expect(ListIssuesQuery.safeParse({ priority: "9" }).success).toBe(false);
    expect(ListIssuesQuery.safeParse({ risk: "wild" }).success).toBe(false);
  });

  it("validates profile and rule inputs with defaults", () => {
    expect(CreateAgentProfileInput.parse({ name: "small", model: "haiku" })).toMatchObject({
      maxAgentMinutes: 60,
      reviewerModel: null,
      extraDisallowedTools: [],
      active: true,
    });
    expect(CreateAgentProfileInput.safeParse({ name: "Bad Name", model: "haiku" }).success).toBe(false);
    expect(CreateProfileRuleInput.parse({ profile: "small" })).toMatchObject({
      label: null,
      riskLevel: null,
      appKey: null,
    });
    expect(CreateProfileRuleInput.safeParse({ profile: "small", riskLevel: "extreme" }).success).toBe(false);
  });
});

describe("agent profile resolution (PM-38)", () => {
  const facts = (over: Partial<Parameters<typeof resolveAgentProfile>[0]> = {}) => ({
    labels: [] as string[],
    riskLevel: "medium" as const,
    appKey: "PM",
    ...over,
  });

  it("built-in label match: low risk + size:small/docs/chore → small model", () => {
    for (const label of ["size:small", "docs", "chore"]) {
      expect(resolveAgentProfile(facts({ labels: [label], riskLevel: "low" }))).toMatchObject({
        name: "small",
        model: "haiku",
      });
    }
    // the small-label rules require low risk
    expect(resolveAgentProfile(facts({ labels: ["docs"], riskLevel: "medium" })).name).toBe("default");
  });

  it("built-in risk match: high risk → strongest model, everything else → default", () => {
    expect(resolveAgentProfile(facts({ riskLevel: "high" }))).toMatchObject({
      name: "strong",
      model: "opus",
    });
    expect(resolveAgentProfile(facts())).toMatchObject({ name: "default", model: "sonnet" });
    expect(resolveAgentProfile(facts({ riskLevel: "low" }))).toMatchObject({ name: "default" });
  });

  it("model:<profile-name> label overrides routing entirely", () => {
    expect(
      resolveAgentProfile(facts({ labels: ["size:small", "model:strong"], riskLevel: "low" })),
    ).toMatchObject({ name: "strong", model: "opus" });
  });

  it("model:<literal> label overrides only the model of the routed profile", () => {
    expect(
      resolveAgentProfile(facts({ labels: ["model:claude-opus-4-8"], riskLevel: "high" })),
    ).toMatchObject({
      name: "strong",
      model: "claude-opus-4-8",
    });
  });

  it("configured rules run before built-ins, in order, and app/label/risk conditions must all match", () => {
    const profiles: AgentProfileSpec[] = [
      {
        name: "docs-bot",
        model: "haiku",
        maxAgentMinutes: 15,
        reviewerModel: null,
        extraDisallowedTools: [],
        active: true,
      },
      {
        name: "pm-bot",
        model: "sonnet",
        maxAgentMinutes: 45,
        reviewerModel: null,
        extraDisallowedTools: [],
        active: true,
      },
    ];
    const rules: ProfileRuleSpec[] = [
      { label: "docs", riskLevel: null, appKey: null, profile: "docs-bot" },
      { label: null, riskLevel: null, appKey: "PM", profile: "pm-bot" },
    ];
    expect(resolveAgentProfile(facts({ labels: ["docs"] }), profiles, rules).name).toBe("docs-bot");
    expect(resolveAgentProfile(facts(), profiles, rules).name).toBe("pm-bot");
    expect(resolveAgentProfile(facts({ appKey: "XX" }), profiles, rules).name).toBe("default");
    expect(resolveAgentProfile(facts({ appKey: "XX", riskLevel: "high" }), profiles, rules)).toMatchObject({
      name: "strong",
    }); // falls through to built-in rules
  });

  it("configured profiles shadow built-ins by name; inactive profiles fall through", () => {
    const custom: AgentProfileSpec = {
      name: "small",
      model: "my-haiku",
      maxAgentMinutes: 10,
      reviewerModel: "haiku",
      extraDisallowedTools: ["Bash(rm:*)"],
      active: true,
    };
    expect(resolveAgentProfile(facts({ labels: ["docs"], riskLevel: "low" }), [custom])).toMatchObject({
      model: "my-haiku",
      maxAgentMinutes: 10,
      extraDisallowedTools: ["Bash(rm:*)"],
    });
    // deactivated: the small rule finds no profile and resolution falls through to default
    expect(
      resolveAgentProfile(facts({ labels: ["docs"], riskLevel: "low" }), [{ ...custom, active: false }]).name,
    ).toBe("default");
  });

  it("hard-falls back to the built-in default when nothing resolves", () => {
    const rules: ProfileRuleSpec[] = [{ label: null, riskLevel: null, appKey: null, profile: "missing" }];
    expect(resolveAgentProfile(facts(), [], rules)).toMatchObject({ name: "default", model: "sonnet" });
  });
});

describe("runner status (PM-57)", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  it("is online within the online window, stale until the stale window, offline after", () => {
    expect(runnerStatus(new Date(now), now)).toBe("online");
    expect(runnerStatus(new Date(now - (RUNNER_ONLINE_WINDOW_MS - 1)), now)).toBe("online");
    expect(runnerStatus(new Date(now - RUNNER_ONLINE_WINDOW_MS), now)).toBe("stale");
    expect(runnerStatus(new Date(now - (RUNNER_STALE_WINDOW_MS - 1)), now)).toBe("stale");
    expect(runnerStatus(new Date(now - RUNNER_STALE_WINDOW_MS), now)).toBe("offline");
  });
});

describe("secret redaction (PM-57)", () => {
  it("redacts common token/key shapes but leaves ordinary text alone", () => {
    expect(redactSecrets("token pm_abcdefghijklmnopqrstuvwxyz01234567 leaked")).toBe(
      "token [redacted] leaked",
    );
    expect(redactSecrets("key sk-ant-api03-abcdefghijklmnopqrstuvwxyz leaked")).toBe("key [redacted] leaked");
    expect(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe(
      "Authorization: [redacted]",
    );
    expect(redactSecrets("gh token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked")).toBe(
      "gh token [redacted] leaked",
    );
    expect(redactSecrets("low memory: 2.0 GB available")).toBe("low memory: 2.0 GB available");
  });
});
