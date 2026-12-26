/**
 * Approvals inbox (PM-67): everything currently waiting on the owner, computed from the DB.
 * Read-only — the page acts through the existing owner-checked services (confirm/reject chat
 * actions, create from draft, reset attempts).
 */
import { apps, chatActions, chatMessages, chatThreads, type Db, issues, runs } from "@pm/db";
import type { IssueDraft, ProposedAction } from "@pm/shared";
import { and, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";

const NEEDS_OWNER_LABEL = "needs-owner";

export interface InboxIssue {
  ref: string;
  title: string;
  updatedAt: Date;
  attemptCount?: number;
  prUrl?: string | null;
  riskLevel?: string;
}

export interface InboxProposal {
  id: string;
  threadId: string;
  appKey: string;
  kind: ProposedAction["kind"];
  summary: string;
  createdAt: Date;
}

export interface InboxDraft {
  threadId: string;
  messageId: number;
  appKey: string;
  title: string;
  createdAt: Date;
}

export interface Inbox {
  count: number;
  proposals: InboxProposal[];
  drafts: InboxDraft[];
  reviews: InboxIssue[];
  blocked: InboxIssue[];
  needsOwner: InboxIssue[];
}

/** One-line, human description of a proposed action. */
export function describeAction(a: ProposedAction): string {
  switch (a.kind) {
    case "update_issue": {
      const fields = Object.entries(a.fields)
        .map(([k, v]) => `${k} → ${Array.isArray(v) ? v.join(", ") : String(v)}`)
        .join("; ");
      return `Update ${a.ref}: ${fields || "(no fields)"}`;
    }
    case "add_comment":
      return `Comment on ${a.ref}: “${a.body.length > 120 ? `${a.body.slice(0, 117)}…` : a.body}”`;
    case "create_issue":
      return `Create issue “${a.draft.title}”`;
    case "reset_attempts":
      return `Reset attempts on ${a.ref}`;
    case "set_runner_pause":
      return a.paused ? `Pause the runner${a.reason ? ` (${a.reason})` : ""}` : "Resume the runner";
  }
}

export async function computeInbox(db: Db): Promise<Inbox> {
  const proposalRows = await db
    .select({
      id: chatActions.id,
      threadId: chatActions.threadId,
      action: chatActions.action,
      createdAt: chatActions.createdAt,
      appKey: apps.key,
    })
    .from(chatActions)
    .innerJoin(chatThreads, eq(chatThreads.id, chatActions.threadId))
    .innerJoin(apps, eq(apps.id, chatThreads.appId))
    .where(eq(chatActions.status, "proposed"))
    .orderBy(desc(chatActions.createdAt));
  const proposals = proposalRows.map((r) => ({
    id: r.id,
    threadId: r.threadId,
    appKey: r.appKey,
    kind: r.action.kind,
    summary: describeAction(r.action),
    createdAt: r.createdAt,
  }));

  const draftRows = await db
    .select({
      threadId: chatMessages.threadId,
      messageId: chatMessages.id,
      draft: chatMessages.draft,
      createdAt: chatMessages.createdAt,
      appKey: apps.key,
    })
    .from(chatMessages)
    .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
    .innerJoin(apps, eq(apps.id, chatThreads.appId))
    .where(and(eq(chatMessages.draftStatus, "proposed"), isNotNull(chatMessages.draft)))
    .orderBy(desc(chatMessages.createdAt));
  const drafts = draftRows.map((r) => ({
    threadId: r.threadId,
    messageId: r.messageId,
    appKey: r.appKey,
    title: (r.draft as IssueDraft | null)?.title ?? "(untitled draft)",
    createdAt: r.createdAt,
  }));

  const open = await db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      state: issues.state,
      labels: issues.labels,
      riskLevel: issues.riskLevel,
      attemptCount: issues.attemptCount,
      updatedAt: issues.updatedAt,
      appKey: apps.key,
    })
    .from(issues)
    .innerJoin(apps, eq(apps.id, issues.appId))
    .where(inArray(issues.state, ["todo", "in_progress", "in_review", "blocked"]))
    .orderBy(desc(issues.updatedAt));
  const ref = (i: { appKey: string; number: number }) => `${i.appKey}-${i.number}`;

  // In review + not low-risk = the runner won't merge it; the owner (or Remote Control) must.
  const reviewCandidates = open.filter((i) => i.state === "in_review" && i.riskLevel !== "low");
  const prs = new Map<string, string>();
  if (reviewCandidates.length) {
    const rows = await db
      .select({ issueId: runs.issueId, prUrl: runs.prUrl })
      .from(runs)
      .where(
        and(
          inArray(
            runs.issueId,
            reviewCandidates.map((i) => i.id),
          ),
          isNotNull(runs.prUrl),
          ne(runs.status, "cancelled"),
        ),
      )
      .orderBy(desc(runs.createdAt));
    for (const r of rows) if (r.prUrl && !prs.has(r.issueId)) prs.set(r.issueId, r.prUrl);
  }
  const reviews = reviewCandidates
    .filter((i) => prs.has(i.id))
    .map((i) => ({
      ref: ref(i),
      title: i.title,
      updatedAt: i.updatedAt,
      prUrl: prs.get(i.id),
      riskLevel: i.riskLevel,
    }));
  const blocked = open
    .filter((i) => i.state === "blocked")
    .map((i) => ({ ref: ref(i), title: i.title, updatedAt: i.updatedAt, attemptCount: i.attemptCount }));
  const needsOwner = open
    .filter((i) => i.state !== "blocked" && i.labels.includes(NEEDS_OWNER_LABEL))
    .map((i) => ({ ref: ref(i), title: i.title, updatedAt: i.updatedAt }));

  return {
    count: proposals.length + drafts.length + reviews.length + blocked.length + needsOwner.length,
    proposals,
    drafts,
    reviews,
    blocked,
    needsOwner,
  };
}
