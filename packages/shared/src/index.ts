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

export const ListIssuesQuery = z.object({
  state: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(",") : undefined))
    .pipe(z.array(IssueState).optional()),
  assignee: z.string().optional(),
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
