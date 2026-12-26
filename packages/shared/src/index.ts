import { z } from "zod";

// ---------- Enums (single source of truth; mirrored as pg enums in @pm/db) ----------

export const ISSUE_STATES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "cancelled",
] as const;
export const IssueState = z.enum(ISSUE_STATES);
export type IssueState = z.infer<typeof IssueState>;

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export const RiskLevel = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevel>;

/** Autonomy level for an App: L0 propose-only, L1 auto-merge low-risk, L2 auto-deploy. */
export const TRUST_LEVELS = ["L0", "L1", "L2"] as const;
export const TrustLevel = z.enum(TRUST_LEVELS);
export type TrustLevel = z.infer<typeof TrustLevel>;

/** 0 = none, 1 = urgent, 2 = high, 3 = medium, 4 = low (Linear convention). */
export const Priority = z.number().int().min(0).max(4);

/** `alerts` lets a scheduled job trigger the owner-alert check (PM-55) and nothing else. */
export const TOKEN_SCOPES = ["read", "write", "admin", "alerts"] as const;
export const TokenScope = z.enum(TOKEN_SCOPES);
export type TokenScope = z.infer<typeof TokenScope>;

export const ALERT_STATUSES = ["firing", "resolved"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export const DOC_KINDS = ["north_star", "design", "spec", "adr", "note"] as const;
export const DocKind = z.enum(DOC_KINDS);
export type DocKind = z.infer<typeof DocKind>;

export const DOC_STATUSES = ["draft", "accepted", "superseded"] as const;
export const DocStatus = z.enum(DOC_STATUSES);
export type DocStatus = z.infer<typeof DocStatus>;

// ---------- Identifiers ----------

/** App key: 2–10 uppercase letters/digits, starting with a letter, e.g. "PM". */
export const AppKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,9}$/, "App key must be 2–10 uppercase letters/digits, starting with a letter");

/** Human-readable issue reference like "PM-12". */
export const ISSUE_REF_RE = /^([A-Z][A-Z0-9]{1,9})-(\d+)$/;

export function parseIssueRef(ref: string): { appKey: string; number: number } | null {
  const m = ISSUE_REF_RE.exec(ref);
  if (!m?.[1] || !m[2]) return null;
  return { appKey: m[1], number: Number(m[2]) };
}

export function formatIssueRef(appKey: string, number: number): string {
  return `${appKey}-${number}`;
}

// ---------- API input schemas ----------

export const CreateAppInput = z.object({
  key: AppKey,
  name: z.string().min(1).max(100),
  description: z.string().max(5000).optional(),
  repoUrl: z.url().optional(),
  defaultBranch: z.string().min(1).max(200).default("main"),
  trustLevel: TrustLevel.default("L0"),
});
export type CreateAppInput = z.infer<typeof CreateAppInput>;

export const UpdateAppInput = CreateAppInput.omit({ key: true }).partial();
export type UpdateAppInput = z.infer<typeof UpdateAppInput>;

export const CreateIssueInput = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(100_000).optional(),
  acceptanceCriteria: z.string().max(20_000).optional(),
  state: IssueState.default("backlog"),
  priority: Priority.default(0),
  riskLevel: RiskLevel.default("low"),
  labels: z.array(z.string().min(1).max(50)).max(20).default([]),
  parentRef: z.string().optional(),
  assignee: z.string().max(100).nullable().optional(),
});
export type CreateIssueInput = z.infer<typeof CreateIssueInput>;

export const UpdateIssueInput = z
  .object({
    title: z.string().min(1).max(300),
    description: z.string().max(100_000).nullable(),
    acceptanceCriteria: z.string().max(20_000).nullable(),
    state: IssueState,
    priority: Priority,
    riskLevel: RiskLevel,
    labels: z.array(z.string().min(1).max(50)).max(20),
    parentRef: z.string().nullable(),
    assignee: z.string().max(100).nullable(),
    /** Admin-only (PM-46): reset the attempt counter, e.g. when unblocking an issue by hand. */
    attemptCount: z.number().int().min(0).max(1000),
    /** Admin-only (PM-51): reset the consecutive infra-cancel streak, e.g. alongside attemptCount. */
    infraCancelCount: z.number().int().min(0).max(1000),
  })
  .partial();
export type UpdateIssueInput = z.infer<typeof UpdateIssueInput>;

/** Accepts "a,b", ["a", "b"] or ["a,b"] (repeatable and/or comma-separated query params). */
const listParam = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const items = (Array.isArray(v) ? v : [v])
      .flatMap((s) => s.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length ? items : undefined;
  });

/** Empty query params ("?q=") mean "not set", not "filter by empty string". */
const blankToUndef = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

export const ListIssuesQuery = z.object({
  state: listParam.pipe(z.array(IssueState).optional()),
  priority: z.preprocess(blankToUndef, z.coerce.number().int().min(0).max(4).optional()),
  risk: z.preprocess(blankToUndef, RiskLevel.optional()),
  /** AND semantics: an issue must carry every given label. */
  label: listParam.pipe(z.array(z.string().max(50)).max(20).optional()),
  assignee: z.preprocess(blankToUndef, z.string().max(100).optional()),
  /** Parent issue ref (e.g. "PM-12") or UUID; lists its direct sub-issues. */
  parent: z.preprocess(blankToUndef, z.string().max(100).optional()),
  /** Full-text search over title, description and acceptance criteria; title matches rank first. */
  q: z.preprocess(blankToUndef, z.string().max(500).optional()),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListIssuesQuery = z.infer<typeof ListIssuesQuery>;

export const CreateCommentInput = z.object({
  body: z.string().min(1).max(50_000),
});
export type CreateCommentInput = z.infer<typeof CreateCommentInput>;

export const AddDependencyInput = z.object({
  blockedByRef: z.string().min(1),
});
export type AddDependencyInput = z.infer<typeof AddDependencyInput>;

// ---------- Documents ----------

/** Doc slug: lowercase letters/digits/dashes, unique within an app, e.g. "vision" or "0001-architecture". */
export const DocSlug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,199}$/, "Slug must be lowercase letters, digits and dashes");

const DocTags = z.array(z.string().min(1).max(50)).max(20);

export const CreateDocumentInput = z.object({
  slug: DocSlug,
  title: z.string().min(1).max(300),
  kind: DocKind.default("note"),
  body: z.string().max(500_000),
  status: DocStatus.default("draft"),
  tags: DocTags.default([]),
});
export type CreateDocumentInput = z.infer<typeof CreateDocumentInput>;

export const UpdateDocumentInput = z
  .object({
    title: z.string().min(1).max(300),
    kind: DocKind,
    body: z.string().max(500_000),
    status: DocStatus,
    tags: DocTags,
  })
  .partial();
export type UpdateDocumentInput = z.infer<typeof UpdateDocumentInput>;

/** Create-or-update by slug. kind/status/tags are only defaulted when the document is created. */
export const UpsertDocumentInput = z.object({
  slug: DocSlug,
  title: z.string().min(1).max(300),
  body: z.string().max(500_000),
  kind: DocKind.optional(),
  status: DocStatus.optional(),
  tags: DocTags.optional(),
});
export type UpsertDocumentInput = z.infer<typeof UpsertDocumentInput>;

export const ListDocumentsQuery = z.object({
  kind: DocKind.optional(),
  status: DocStatus.optional(),
  tag: z.string().optional(),
  /** Case-insensitive substring match on slug, title and body. */
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListDocumentsQuery = z.infer<typeof ListDocumentsQuery>;

// ---------- Runs / runners ----------

export const RUN_STATUSES = ["claimed", "running", "succeeded", "failed", "cancelled", "expired"] as const;
export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;
export const ACTIVE_RUN_STATUSES = ["claimed", "running"] as const satisfies readonly RunStatus[];

/** Labels that make an issue ineligible for automatic claiming. */
export const UNCLAIMABLE_LABELS = ["epic", "needs-owner"] as const;
/** After this many failed/expired attempts an issue is moved to `blocked`. */
export const MAX_RUN_ATTEMPTS = 3;
/** Lease length granted on claim and on each heartbeat. */
export const RUN_LEASE_SECONDS = 300;

export const RunnerName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes");

/** Resource snapshot a runner reports with each heartbeat (PM-36); stored latest-only plus a sampled history. */
export const RunnerStatsInput = z.object({
  availableMemoryBytes: z.number().int().min(0).optional(),
  swapUsedBytes: z.number().int().min(0).optional(),
  /** [1, 5, 15]-minute load averages, as from `os.loadavg()`. */
  loadAvg: z.tuple([z.number(), z.number(), z.number()]).optional(),
  cpuCount: z.number().int().min(0).optional(),
  /** Runs this runner currently has in flight. */
  activeRuns: z.number().int().min(0).optional(),
});
export type RunnerStatsInput = z.infer<typeof RunnerStatsInput>;

/** One-shot remote controls delivered via the heartbeat response (PM-57). */
export const RUNNER_COMMANDS = ["drain", "resume", "restart", "update_now"] as const;
export const RunnerCommand = z.enum(RUNNER_COMMANDS);
export type RunnerCommand = z.infer<typeof RunnerCommand>;

export const IssueRunnerCommandInput = z.object({ command: RunnerCommand });
export type IssueRunnerCommandInput = z.infer<typeof IssueRunnerCommandInput>;

/** Structured runner lifecycle event (PM-57): type + message only, no raw stdout or data payload.
 *  "preview" (PM-68) reports a preview deployment stuck in ERROR with the Neon branch-limit
 *  symptom, so the owner alert (PM-55) can be driven from it. */
export const RunnerEventInput = z.object({
  type: z.enum(["gate", "command", "update", "preview"]),
  message: z.string().max(2000),
});
export type RunnerEventInput = z.infer<typeof RunnerEventInput>;

export const RunnerHeartbeatInput = z.object({
  name: RunnerName,
  hostname: z.string().max(255).optional(),
  capabilities: z.array(z.string().max(50)).max(50).default([]),
  version: z.string().max(50).optional(),
  stats: RunnerStatsInput.optional(),
  /** Reason the last preflight health check failed (e.g. CLI not logged in), or null if healthy. */
  lastPreflightProblem: z.string().max(2000).nullable().optional(),
  /** Acknowledges a command delivered by a previous heartbeat response (PM-57). */
  ack: RunnerCommand.optional(),
  /** Structured events to append to this runner's event feed (PM-57); redacted server-side. */
  events: z.array(RunnerEventInput).max(20).optional(),
});
export type RunnerHeartbeatInput = z.infer<typeof RunnerHeartbeatInput>;

export const ClaimRunInput = z.object({
  runnerName: RunnerName,
  appKeys: z.array(AppKey).min(1).max(50),
  /** Principal the work is done as, e.g. "agent:worker". Recorded as the issue assignee. */
  agent: z
    .string()
    .regex(/^agent:[a-z0-9][a-z0-9-]*$/)
    .default("agent:worker"),
});
export type ClaimRunInput = z.infer<typeof ClaimRunInput>;

export const RunHeartbeatInput = z.object({
  status: z.enum(["claimed", "running"]).optional(),
  branch: z.string().max(255).optional(),
});
export type RunHeartbeatInput = z.infer<typeof RunHeartbeatInput>;

export const RunEventInput = z.object({
  type: z.enum(["log", "message", "tool", "status", "error", "validation"]),
  message: z.string().max(20_000),
  data: z.record(z.string(), z.unknown()).optional(),
});
export const AppendRunEventsInput = z.object({ events: z.array(RunEventInput).min(1).max(200) });
export type AppendRunEventsInput = z.infer<typeof AppendRunEventsInput>;

/** Token/cost usage for one model. The cost is notional (PM-66): runs use the Claude subscription,
 *  so `costUsd` is informational, not a charge. */
export const ModelUsage = z
  .object({
    inputTokens: z.number().int().min(0).optional(),
    outputTokens: z.number().int().min(0).optional(),
    cacheReadTokens: z.number().int().min(0).optional(),
    cacheWriteTokens: z.number().int().min(0).optional(),
    costUsd: z.number().min(0).optional(),
    durationMs: z.number().int().min(0).optional(),
  })
  .partial();
export type ModelUsage = z.infer<typeof ModelUsage>;

/** Usage keyed by model name, so a run's worker/reviewer/conflict-resolution steps can use
 *  different models without collapsing their token counts together (PM-66). */
export const RunUsage = z.record(z.string().max(100), ModelUsage);
export type RunUsage = z.infer<typeof RunUsage>;

function addNum(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function mergeModelUsage(a?: ModelUsage, b?: ModelUsage): ModelUsage {
  if (!a) return b ?? {};
  if (!b) return a;
  return {
    inputTokens: addNum(a.inputTokens, b.inputTokens),
    outputTokens: addNum(a.outputTokens, b.outputTokens),
    cacheReadTokens: addNum(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: addNum(a.cacheWriteTokens, b.cacheWriteTokens),
    costUsd: addNum(a.costUsd, b.costUsd),
    durationMs: addNum(a.durationMs, b.durationMs),
  };
}

/** Combine usage from two steps (e.g. worker + reviewer) into one run's total, per model (PM-66). */
export function mergeRunUsage(a?: RunUsage, b?: RunUsage): RunUsage | undefined {
  if (!a || !b) return a ?? b;
  const out: RunUsage = { ...a };
  for (const [model, usage] of Object.entries(b)) out[model] = mergeModelUsage(out[model], usage);
  return out;
}

export const FinishRunInput = z.object({
  status: z.enum(["succeeded", "failed", "cancelled"]),
  summary: z.string().max(20_000).optional(),
  error: z.string().max(20_000).optional(),
  branch: z.string().max(255).optional(),
  prUrl: z.url().optional(),
  usage: RunUsage.optional(),
});
export type FinishRunInput = z.infer<typeof FinishRunInput>;

/** Additively merges usage into a run's existing `usage` regardless of run status (PM-66,
 *  PM-62 PR keeper): conflict-resolution steps run after the run that opened the PR has
 *  already finished. */
export const AddRunUsageInput = z.object({ usage: RunUsage });
export type AddRunUsageInput = z.infer<typeof AddRunUsageInput>;

export const SetPauseInput = z.object({ paused: z.boolean(), reason: z.string().max(500).optional() });
export type SetPauseInput = z.infer<typeof SetPauseInput>;

// ---------- AWS cloud runners (PM-61) ----------

/** Our tracked lifecycle for a launched instance. The AWS account is the real source of truth;
 *  these are the states the control plane itself drives (start → running, stop, terminate). */
export const CLOUD_INSTANCE_STATES = ["running", "stopped", "terminated"] as const;
export const CloudInstanceState = z.enum(CLOUD_INSTANCE_STATES);
export type CloudInstanceState = z.infer<typeof CloudInstanceState>;

export interface AwsInstanceType {
  type: string;
  /** Approximate on-demand us-east-1 Linux price. Notional (PM-66-style): shown for the start
   *  confirmation and the spend estimate, never a billed amount. */
  usdPerHour: number;
  vcpus: number;
  memoryGiB: number;
}

/**
 * Allow-list of EC2 instance types the owner may launch, with approximate hourly pricing.
 * Mirrors the default `AllowedInstanceTypes` in the PM-59 CloudFormation template, which enforces
 * the same list in IAM (so a non-allow-listed type is denied twice — here for a clear error, and
 * at the AWS API as the real guardrail).
 */
export const AWS_INSTANCE_TYPES: readonly AwsInstanceType[] = [
  { type: "t3.micro", usdPerHour: 0.0104, vcpus: 2, memoryGiB: 1 },
  { type: "t3.small", usdPerHour: 0.0208, vcpus: 2, memoryGiB: 2 },
  { type: "t3.medium", usdPerHour: 0.0416, vcpus: 2, memoryGiB: 4 },
  { type: "t4g.small", usdPerHour: 0.0168, vcpus: 2, memoryGiB: 2 },
  { type: "t4g.medium", usdPerHour: 0.0336, vcpus: 2, memoryGiB: 4 },
  { type: "c7g.medium", usdPerHour: 0.0361, vcpus: 1, memoryGiB: 2 },
] as const;

/** The allow-listed type (with pricing/specs), or undefined if the type isn't on the list. */
export function awsInstanceType(type: string): AwsInstanceType | undefined {
  return AWS_INSTANCE_TYPES.find((t) => t.type === type);
}

/** Default auto-stop timer offered in the UI (hours). */
export const AWS_DEFAULT_AUTO_STOP_HOURS = 4;
/** Hard upper bound on the auto-stop timer (hours). A start requesting more is refused. */
export const AWS_MAX_AUTO_STOP_HOURS = 24;
/** Default month-to-date spend cap (USD) when PM_AWS_MONTHLY_CAP_USD is unset. Matches the
 *  CloudFormation `MonthlyBudgetUsd` default. */
export const AWS_DEFAULT_MONTHLY_CAP_USD = 50;

/** Optional human label for the instance; becomes its EC2 `Name` tag. */
const CloudInstanceName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes")
  .optional();

export const StartInstanceInput = z.object({
  instanceType: z.string().min(1).max(50),
  /** Mandatory auto-stop timer in hours (0 < h ≤ 24). No default on purpose: a start with no
   *  timer must be refused, so the caller always chooses one (the UI defaults the field to 4h). */
  autoStopHours: z.number().positive().max(AWS_MAX_AUTO_STOP_HOURS),
  name: CloudInstanceName,
});
export type StartInstanceInput = z.infer<typeof StartInstanceInput>;

// ---------- Outcome classification (PM-46, PM-47) ----------

/** Transport-level auth failures the runner can't fix (CLI needs re-login, bad API key, ...). */
const AUTH_ERROR = /not logged in|please run \/login|invalid api key|authentication/i;
export function isAuthError(text: string): boolean {
  return AUTH_ERROR.test(text);
}

/**
 * Classifies an agent-step error as an infrastructure problem vs a genuine agent failure
 * (PM-46, incident 2026-12-15; tightened PM-47). Transport errors, auth errors, rate/usage
 * limits and stalls/timeouts are the runner's or Anthropic's fault, not the agent's. The 5xx
 * match requires an HTTP-status context (status/HTTP/API Error/"... Internal") so ordinary
 * numbers in agent error text (e.g. "expected 500 got 200") aren't misclassified as infra.
 */
const INFRA_ERROR =
  /connection closed|connection reset|stalled mid-stream|socket hang up|ECONNRESET|ETIMEDOUT|network error|overloaded|(?:status|http)\s*:?\s*5\d{2}\b|\b5\d{2}\s*internal\b|api error:?\s*5\d{2}\b|internal server error|bad gateway|service unavailable|gateway timeout|rate[ _-]?limit|usage limit|quota exceeded|too many requests|\b429\b|exited \d+ without a result|no output for|exceeded its .* hard cap/i;

export function isInfraError(text: string): boolean {
  return isAuthError(text) || INFRA_ERROR.test(text);
}

// ---------- Secret redaction (PM-57) ----------

/**
 * Patterns matching common secret/token shapes, so runner events shown in the UI never leak a
 * credential even if one ends up in a gate problem or command message. Applied server-side before
 * a runner event is stored (defense in depth; the runner itself should never send raw secrets).
 */
const SECRET_PATTERNS: RegExp[] = [
  /pm_[A-Za-z0-9_-]{20,}/g, // this app's own API tokens
  /sk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic API keys
  /sk-[A-Za-z0-9]{20,}/g, // generic OpenAI-style secret keys
  /gh[ps]_[A-Za-z0-9]{30,}/g, // GitHub personal access tokens
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /AKIA[0-9A-Z]{12,}/g, // AWS access key id
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
  return out;
}

// ---------- Runner status (PM-57) ----------

export const RUNNER_STATUSES = ["online", "stale", "offline"] as const;
export type RunnerStatus = (typeof RUNNER_STATUSES)[number];

/** A runner is "online" if it heartbeated within this window (daemon beats every ~30s). */
export const RUNNER_ONLINE_WINDOW_MS = 2 * 60_000;
/** Between online and this window it's "stale" (missed a few heartbeats); beyond it, "offline". */
export const RUNNER_STALE_WINDOW_MS = 10 * 60_000;

export function runnerStatus(lastHeartbeatAt: Date | string, now = Date.now()): RunnerStatus {
  const age = now - new Date(lastHeartbeatAt).getTime();
  if (age < RUNNER_ONLINE_WINDOW_MS) return "online";
  if (age < RUNNER_STALE_WINDOW_MS) return "stale";
  return "offline";
}

// ---------- Agent profiles & routing rules (PM-38) ----------

/** Issue label that overrides routing: `model:<profile-name>` or `model:<literal-model>`. */
export const MODEL_LABEL_PREFIX = "model:";

/** Labels that mark an issue as small enough for the small model (with low risk). */
export const SMALL_ISSUE_LABELS = ["size:small", "docs", "chore"] as const;

export const AgentProfileName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,49}$/, "lowercase letters, digits and dashes");

/** Model string passed to `claude --model` (alias like "haiku" or a full model id). */
const ModelName = z.string().min(1).max(100);

export const CreateAgentProfileInput = z.object({
  name: AgentProfileName,
  model: ModelName,
  /** Hard wall-clock limit for the agent step; the runner kills claude after this. */
  maxAgentMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(60),
  /** Model for the reviewer step; null = the runner's default. */
  reviewerModel: ModelName.nullable().default(null),
  /** Appended to the runner's built-in disallowed-tools list. */
  extraDisallowedTools: z.array(z.string().min(1).max(200)).max(100).default([]),
  active: z.boolean().default(true),
});
export type CreateAgentProfileInput = z.infer<typeof CreateAgentProfileInput>;

export const UpdateAgentProfileInput = CreateAgentProfileInput.omit({ name: true }).partial();
export type UpdateAgentProfileInput = z.infer<typeof UpdateAgentProfileInput>;

export const CreateProfileRuleInput = z.object({
  /** Target profile, referenced by name. */
  profile: AgentProfileName,
  /** Evaluation order (ascending). Default: appended after the existing rules. */
  position: z.number().int().min(0).max(100_000).optional(),
  /** Issue must carry this label (null = any). */
  label: z.string().min(1).max(50).nullable().default(null),
  /** Issue must have this risk level (null = any). */
  riskLevel: RiskLevel.nullable().default(null),
  /** Issue must belong to this app (null = any). */
  appKey: AppKey.nullable().default(null),
});
export type CreateProfileRuleInput = z.infer<typeof CreateProfileRuleInput>;

export const UpdateProfileRuleInput = z
  .object({
    profile: AgentProfileName,
    position: z.number().int().min(0).max(100_000),
    label: z.string().min(1).max(50).nullable(),
    riskLevel: RiskLevel.nullable(),
    appKey: AppKey.nullable(),
  })
  .partial();
export type UpdateProfileRuleInput = z.infer<typeof UpdateProfileRuleInput>;

/** Profile as resolved at claim time; the runner applies it (model, timeout, tools). */
export interface ResolvedAgentProfile {
  name: string;
  model: string;
  maxAgentMinutes: number;
  reviewerModel: string | null;
  extraDisallowedTools: string[];
}

export interface AgentProfileSpec extends ResolvedAgentProfile {
  active: boolean;
}

/** One routing rule: all non-null conditions must match; first match (in order) wins. */
export interface ProfileRuleSpec {
  label: string | null;
  riskLevel: RiskLevel | null;
  appKey: string | null;
  /** Target profile name. */
  profile: string;
}

const BUILTIN_DEFAULT_PROFILE: AgentProfileSpec = {
  name: "default",
  model: "sonnet",
  maxAgentMinutes: 60,
  reviewerModel: "sonnet",
  extraDisallowedTools: [],
  active: true,
};

/**
 * Built-in profiles, usable with zero configuration. A configured profile with the same name
 * shadows the built-in one (deactivating it disables that name entirely).
 * All models run on the owner's Claude subscription; smaller models save quota and time.
 */
export const DEFAULT_AGENT_PROFILES: AgentProfileSpec[] = [
  {
    name: "small",
    model: "haiku",
    maxAgentMinutes: 30,
    reviewerModel: "haiku",
    extraDisallowedTools: [],
    active: true,
  },
  BUILTIN_DEFAULT_PROFILE,
  {
    name: "strong",
    model: "opus",
    maxAgentMinutes: 90,
    reviewerModel: "sonnet",
    extraDisallowedTools: [],
    active: true,
  },
];

/** Built-in routing, evaluated after any configured rules (a configured catch-all overrides it). */
export const DEFAULT_PROFILE_RULES: ProfileRuleSpec[] = [
  ...SMALL_ISSUE_LABELS.map((label) => ({
    label,
    riskLevel: "low" as RiskLevel,
    appKey: null,
    profile: "small",
  })),
  { label: null, riskLevel: "high", appKey: null, profile: "strong" },
  { label: null, riskLevel: null, appKey: null, profile: "default" },
];

/** What rule resolution looks at on the claimed issue. */
export interface ProfileRoutingFacts {
  labels: string[];
  riskLevel: RiskLevel;
  appKey: string;
}

export function ruleMatches(rule: ProfileRuleSpec, facts: ProfileRoutingFacts): boolean {
  return (
    (rule.label === null || facts.labels.includes(rule.label)) &&
    (rule.riskLevel === null || rule.riskLevel === facts.riskLevel) &&
    (rule.appKey === null || rule.appKey === facts.appKey)
  );
}

function asResolved(p: AgentProfileSpec): ResolvedAgentProfile {
  return {
    name: p.name,
    model: p.model,
    maxAgentMinutes: p.maxAgentMinutes,
    reviewerModel: p.reviewerModel,
    extraDisallowedTools: p.extraDisallowedTools,
  };
}

/**
 * Resolve which profile an issue runs with:
 * 1. A `model:<name>` label naming a profile → that profile.
 * 2. First matching rule — configured rules (in order), then the built-in defaults.
 * 3. A `model:<name>` label that names no profile overrides just the model of the rule result.
 * Inactive profiles never resolve; rules pointing at them fall through to the next rule.
 */
export function resolveAgentProfile(
  facts: ProfileRoutingFacts,
  profiles: AgentProfileSpec[] = [],
  rules: ProfileRuleSpec[] = [],
): ResolvedAgentProfile {
  const byName = (name: string): ResolvedAgentProfile | null => {
    const configured = profiles.find((p) => p.name === name);
    if (configured) return configured.active ? asResolved(configured) : null;
    const builtin = DEFAULT_AGENT_PROFILES.find((p) => p.name === name);
    return builtin ? asResolved(builtin) : null;
  };

  const override = facts.labels
    .find((l) => l.startsWith(MODEL_LABEL_PREFIX) && l.length > MODEL_LABEL_PREFIX.length)
    ?.slice(MODEL_LABEL_PREFIX.length);
  if (override) {
    const profile = byName(override);
    if (profile) return profile;
  }

  for (const rule of [...rules, ...DEFAULT_PROFILE_RULES]) {
    if (!ruleMatches(rule, facts)) continue;
    const profile = byName(rule.profile);
    if (!profile) continue;
    return override ? { ...profile, model: override } : profile;
  }

  // Unreachable unless every profile the rules point at is inactive: hard-fall back to built-ins.
  const fallback = asResolved(BUILTIN_DEFAULT_PROFILE);
  return override ? { ...fallback, model: override } : fallback;
}

// ---------- Chat (PM-42): threads, messages, issue drafts ----------

export const CHAT_MESSAGE_ROLES = ["user", "assistant"] as const;
export const ChatMessageRole = z.enum(CHAT_MESSAGE_ROLES);
export type ChatMessageRole = z.infer<typeof ChatMessageRole>;

/** A thread is `awaiting_reply` from the moment the owner posts until the assistant answers. */
export const CHAT_THREAD_STATUSES = ["idle", "awaiting_reply"] as const;
export const ChatThreadStatus = z.enum(CHAT_THREAD_STATUSES);
export type ChatThreadStatus = z.infer<typeof ChatThreadStatus>;

/** Lifecycle of a draft attached to an assistant message. */
export const DRAFT_STATUSES = ["proposed", "created", "dismissed"] as const;
export const DraftStatus = z.enum(DRAFT_STATUSES);
export type DraftStatus = z.infer<typeof DraftStatus>;

/**
 * A structured issue draft the chat assistant proposes (PM-40/PM-42). Richer than
 * `CreateIssueInput` (array criteria, free-text dependency references read better in a chat UI)
 * — `toCreateIssueInput` flattens it to what the API accepts; dependencies are resolved against
 * existing issues and applied separately via `add_dependency` once the issue exists.
 */
export const IssueDraftSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().min(1).max(100_000),
  acceptanceCriteria: z.array(z.string().min(1).max(2000)).min(1).max(20),
  priority: Priority,
  riskLevel: RiskLevel,
  labels: z.array(z.string().min(1).max(50)).max(20).default([]),
  /** Free-text references to issues this would depend on, e.g. "PM-33" or a title fragment. */
  dependencies: z.array(z.string().min(1).max(200)).max(20).default([]),
});
export type IssueDraft = z.infer<typeof IssueDraftSchema>;

export function toCreateIssueInput(draft: IssueDraft): CreateIssueInput {
  return CreateIssueInput.parse({
    title: draft.title,
    description: draft.description,
    acceptanceCriteria: draft.acceptanceCriteria.map((c) => `- ${c}`).join("\n"),
    priority: draft.priority,
    riskLevel: draft.riskLevel,
    labels: draft.labels,
  });
}

export const CreateChatThreadInput = z.object({ title: z.string().max(300).optional() });
export type CreateChatThreadInput = z.infer<typeof CreateChatThreadInput>;

export const CreateChatMessageInput = z.object({
  role: ChatMessageRole,
  content: z.string().min(1).max(50_000),
  /** Only valid on an assistant message proposing a structured issue draft. */
  draft: IssueDraftSchema.optional(),
  /** Only valid on an assistant message (PM-56): structured actions for the owner to confirm. */
  actions: z
    .array(z.lazy(() => ProposedActionSchema))
    .max(5)
    .optional(),
});
export type CreateChatMessageInput = z.infer<typeof CreateChatMessageInput>;

/** The UI calls this while its chat panel is open/closed (PM-42). */
export const SetChatThreadActiveInput = z.object({ active: z.boolean() });
export type SetChatThreadActiveInput = z.infer<typeof SetChatThreadActiveInput>;

/**
 * Window a thread counts as "active" for the runner's poll cadence (PM-42): ~1-2s while any
 * thread is active, the normal 15-30s cadence otherwise. The UI re-marks a thread active more
 * often than this so it stays "active" as long as the panel is open.
 */
export const CHAT_ACTIVE_WINDOW_MS = 10_000;

export const ClaimChatThreadInput = z.object({
  runnerName: RunnerName,
  appKeys: z.array(AppKey).min(1).max(50),
});
export type ClaimChatThreadInput = z.infer<typeof ClaimChatThreadInput>;

// ---------- Chat proposed actions (PM-56) ----------

/**
 * Structured changes the chat assistant can propose but never apply itself. The owner confirms
 * each one explicitly; the server then executes it as `user:<login>` via the same services used
 * everywhere else. `update_issue` excludes `attemptCount`/`infraCancelCount` — those have their own
 * `reset_attempts` kind so the UI can label it plainly. Nothing here spends money (that's always a
 * separate proposal).
 */
export const PROPOSED_ACTION_KINDS = [
  "update_issue",
  "add_comment",
  "create_issue",
  "reset_attempts",
  "set_runner_pause",
] as const;
export type ProposedActionKind = (typeof PROPOSED_ACTION_KINDS)[number];

const IssueRef = z.string().min(1).max(50);

export const ProposedActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("update_issue"),
    ref: IssueRef,
    fields: UpdateIssueInput.omit({ attemptCount: true, infraCancelCount: true }),
  }),
  z.object({
    kind: z.literal("add_comment"),
    ref: IssueRef,
    body: z.string().min(1).max(10_000),
  }),
  z.object({
    kind: z.literal("create_issue"),
    draft: IssueDraftSchema,
  }),
  z.object({
    kind: z.literal("reset_attempts"),
    ref: IssueRef,
  }),
  z.object({
    kind: z.literal("set_runner_pause"),
    paused: z.boolean(),
    reason: z.string().max(500).optional(),
  }),
]);
export type ProposedAction = z.infer<typeof ProposedActionSchema>;

/** Lifecycle of a proposed action: confirmed exactly once, or rejected, by the owner. */
export const CHAT_ACTION_STATUSES = ["proposed", "executed", "rejected"] as const;
export const ChatActionStatus = z.enum(CHAT_ACTION_STATUSES);
export type ChatActionStatus = z.infer<typeof ChatActionStatus>;
