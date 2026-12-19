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

export const TOKEN_SCOPES = ["read", "write", "admin"] as const;
export const TokenScope = z.enum(TOKEN_SCOPES);
export type TokenScope = z.infer<typeof TokenScope>;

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

const RunnerName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes");

export const RunnerHeartbeatInput = z.object({
  name: RunnerName,
  hostname: z.string().max(255).optional(),
  capabilities: z.array(z.string().max(50)).max(50).default([]),
  version: z.string().max(50).optional(),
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

export const RunUsage = z
  .object({
    inputTokens: z.number().int().min(0).optional(),
    outputTokens: z.number().int().min(0).optional(),
    cacheReadTokens: z.number().int().min(0).optional(),
    cacheWriteTokens: z.number().int().min(0).optional(),
    costUsd: z.number().min(0).optional(),
    model: z.string().max(100).optional(),
    durationMs: z.number().int().min(0).optional(),
  })
  .partial();
export type RunUsage = z.infer<typeof RunUsage>;

export const FinishRunInput = z.object({
  status: z.enum(["succeeded", "failed", "cancelled"]),
  summary: z.string().max(20_000).optional(),
  error: z.string().max(20_000).optional(),
  branch: z.string().max(255).optional(),
  prUrl: z.url().optional(),
  usage: RunUsage.optional(),
});
export type FinishRunInput = z.infer<typeof FinishRunInput>;

export const SetPauseInput = z.object({ paused: z.boolean(), reason: z.string().max(500).optional() });
export type SetPauseInput = z.infer<typeof SetPauseInput>;
