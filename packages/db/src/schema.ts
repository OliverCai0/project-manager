import {
  ALERT_STATUSES,
  CHAT_ACTION_STATUSES,
  CHAT_MESSAGE_ROLES,
  CHAT_THREAD_STATUSES,
  CLOUD_INSTANCE_STATES,
  DOC_KINDS,
  DOC_STATUSES,
  DRAFT_STATUSES,
  ISSUE_STATES,
  type IssueDraft,
  type ProposedAction,
  RISK_LEVELS,
  RUN_STATUSES,
  type RunUsage,
  TRUST_LEVELS,
} from "@pm/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const issueState = pgEnum("issue_state", ISSUE_STATES);
export const riskLevel = pgEnum("risk_level", RISK_LEVELS);
export const trustLevel = pgEnum("trust_level", TRUST_LEVELS);
export const runStatus = pgEnum("run_status", RUN_STATUSES);
export const docKind = pgEnum("doc_kind", DOC_KINDS);
export const docStatus = pgEnum("doc_status", DOC_STATUSES);
export const chatThreadStatus = pgEnum("chat_thread_status", CHAT_THREAD_STATUSES);
export const chatMessageRole = pgEnum("chat_message_role", CHAT_MESSAGE_ROLES);
export const chatDraftStatus = pgEnum("chat_draft_status", DRAFT_STATUSES);
export const chatActionStatus = pgEnum("chat_action_status", CHAT_ACTION_STATUSES);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/** An App is one product being built (has its own repo, infra, spec). */
export const apps = pgTable(
  "apps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    repoUrl: text("repo_url"),
    defaultBranch: text("default_branch").notNull().default("main"),
    trustLevel: trustLevel("trust_level").notNull().default("L0"),
    /** Monotonic counter used to allocate per-app issue numbers (PM-1, PM-2, ...). */
    issueCounter: integer("issue_counter").notNull().default(0),
    ...timestamps,
  },
  (t) => [uniqueIndex("apps_key_uq").on(t.key)],
);

export const issues = pgTable(
  "issues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    acceptanceCriteria: text("acceptance_criteria"),
    state: issueState("state").notNull().default("backlog"),
    priority: integer("priority").notNull().default(0),
    riskLevel: riskLevel("risk_level").notNull().default("low"),
    labels: text("labels").array().notNull().default(sql`'{}'::text[]`),
    parentId: uuid("parent_id"),
    /** "user:<login>" or "agent:<name>"; null = unassigned. */
    assignee: text("assignee"),
    attemptCount: integer("attempt_count").notNull().default(0),
    /** Consecutive infra-classified cancellations since the last success/genuine failure (PM-47). */
    infraCancelCount: integer("infra_cancel_count").notNull().default(0),
    createdBy: text("created_by").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("issues_app_number_uq").on(t.appId, t.number),
    index("issues_app_state_idx").on(t.appId, t.state),
    index("issues_parent_idx").on(t.parentId),
    foreignKey({ columns: [t.parentId], foreignColumns: [t.id], name: "issues_parent_fk" }).onDelete(
      "set null",
    ),
  ],
);

/** issue_id is blocked by blocked_by_id. */
export const issueDependencies = pgTable(
  "issue_dependencies",
  {
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    blockedById: uuid("blocked_by_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.issueId, t.blockedById] })],
);

export const comments = pgTable(
  "comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    author: text("author").notNull(),
    body: text("body").notNull(),
    ...timestamps,
  },
  (t) => [index("comments_issue_idx").on(t.issueId, t.createdAt)],
);

/** Immutable audit/event log. Every mutation writes one row. */
export const activity = pgTable(
  "activity",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    appId: uuid("app_id").references(() => apps.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "cascade" }),
    actor: text("actor").notNull(),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("activity_issue_idx").on(t.issueId, t.id), index("activity_app_idx").on(t.appId, t.id)],
);

/** Machine credentials for agents/runners. Only a SHA-256 hash of the token is stored. */
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Identity recorded as actor, e.g. "agent:planner" or "runner:macbook". */
    principal: text("principal").notNull(),
    tokenHash: text("token_hash").notNull(),
    /** First chars of the token for identification in UIs/logs. */
    prefix: text("prefix").notNull(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("api_tokens_hash_uq").on(t.tokenHash)],
);

/** A machine that executes agent runs (e.g. the owner's MacBook). */
export const runners = pgTable(
  "runners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Principal of the token that registered it, e.g. "runner:macbook". */
    principal: text("principal").notNull(),
    hostname: text("hostname"),
    version: text("version"),
    capabilities: text("capabilities").array().notNull().default(sql`'{}'::text[]`),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
    /** Latest resource snapshot reported by the runner (PM-36); null fields mean "not reported". */
    availableMemoryBytes: bigint("available_memory_bytes", { mode: "number" }),
    swapUsedBytes: bigint("swap_used_bytes", { mode: "number" }),
    loadAvg1: doublePrecision("load_avg_1"),
    loadAvg5: doublePrecision("load_avg_5"),
    loadAvg15: doublePrecision("load_avg_15"),
    cpuCount: integer("cpu_count"),
    activeRunsCount: integer("active_runs_count"),
    /** Reason the last preflight health check failed, or null when healthy or never run. */
    lastPreflightProblem: text("last_preflight_problem"),
    /** Owner-requested: finish the current run, claim nothing new (PM-57). Authoritative; echoed with every heartbeat. */
    draining: boolean("draining").notNull().default(false),
    /** A command queued for delivery on the runner's next heartbeat (PM-57), or null. */
    pendingCommand: text("pending_command"),
    pendingCommandAt: timestamp("pending_command_at", { withTimezone: true }),
    /** Principal (always "user:<login>") that issued `pendingCommand`. */
    pendingCommandBy: text("pending_command_by"),
    /** Most recently acknowledged command, for "shown as done" display. */
    lastCommand: text("last_command"),
    lastCommandAt: timestamp("last_command_at", { withTimezone: true }),
    lastCommandBy: text("last_command_by"),
    ...timestamps,
  },
  (t) => [uniqueIndex("runners_name_uq").on(t.name)],
);

/**
 * Last ~50 structured runner lifecycle events (PM-57): command issued/acked, reported gate
 * problems. Type + message only — messages are redacted server-side before insert, never raw
 * stdout.
 */
export const runnerEvents = pgTable(
  "runner_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("runner_events_runner_idx").on(t.runnerId, t.id)],
);

/**
 * Compact per-minute history of a runner's resource snapshot (PM-36), so the UI can chart it.
 * Downsampled to at most one row per runner per minute and pruned after 7 days.
 */
export const runnerSamples = pgTable(
  "runner_samples",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    availableMemoryBytes: bigint("available_memory_bytes", { mode: "number" }),
    swapUsedBytes: bigint("swap_used_bytes", { mode: "number" }),
    loadAvg1: doublePrecision("load_avg_1"),
    cpuCount: integer("cpu_count"),
    activeRuns: integer("active_runs"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("runner_samples_runner_idx").on(t.runnerId, t.createdAt),
    index("runner_samples_created_idx").on(t.createdAt),
  ],
);

/** Named execution profile (PM-38): which model, time limit and tool policy a run uses. */
export const agentProfiles = pgTable(
  "agent_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Passed to `claude --model`: an alias ("haiku", "sonnet", "opus") or a full model id. */
    model: text("model").notNull(),
    /** Hard wall-clock limit for the agent step, enforced by the runner. */
    maxAgentMinutes: integer("max_agent_minutes").notNull().default(60),
    /** Model for the reviewer step; null = runner default. */
    reviewerModel: text("reviewer_model"),
    /** Appended to the runner's built-in disallowed-tools list. */
    extraDisallowedTools: text("extra_disallowed_tools").array().notNull().default(sql`'{}'::text[]`),
    active: boolean("active").notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex("agent_profiles_name_uq").on(t.name)],
);

/** Ordered routing rules (PM-38): first rule whose non-null conditions all match picks the profile. */
export const agentProfileRules = pgTable(
  "agent_profile_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Evaluation order, ascending. */
    position: integer("position").notNull(),
    /** Issue must carry this label (null = any). */
    label: text("label"),
    /** Issue must have this risk level (null = any). */
    riskLevel: riskLevel("risk_level"),
    /** Issue must belong to this app (null = any). */
    appId: uuid("app_id").references(() => apps.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => agentProfiles.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (t) => [index("agent_profile_rules_position_idx").on(t.position)],
);

/** One attempt by an agent at an issue, executed by a runner under a lease. */
export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    runnerId: uuid("runner_id").references(() => runners.id, { onDelete: "set null" }),
    /** Agent principal doing the work, e.g. "agent:worker". */
    agent: text("agent").notNull(),
    status: runStatus("status").notNull().default("claimed"),
    attempt: integer("attempt").notNull().default(1),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    branch: text("branch"),
    prUrl: text("pr_url"),
    summary: text("summary"),
    error: text("error"),
    usage: jsonb("usage").$type<RunUsage>(),
    /** Agent profile name and model resolved at claim time (PM-38). */
    profile: text("profile"),
    model: text("model"),
    ...timestamps,
  },
  (t) => [
    index("runs_issue_idx").on(t.issueId, t.createdAt),
    index("runs_status_lease_idx").on(t.status, t.leaseExpiresAt),
    index("runs_runner_idx").on(t.runnerId, t.status),
  ],
);

/** Append-only stream of what happened during a run (feeds the live timeline). */
export const runEvents = pgTable(
  "run_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    message: text("message").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("run_events_run_idx").on(t.runId, t.id)],
);

/** Versioned document per app (north-star, designs, specs, ADRs): one source of truth for humans and agents. */
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    kind: docKind("kind").notNull().default("note"),
    body: text("body").notNull(),
    status: docStatus("status").notNull().default("draft"),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    /** Principal that wrote the current body, e.g. "user:owner" or "agent:planner". */
    updatedBy: text("updated_by").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("documents_app_slug_uq").on(t.appId, t.slug),
    index("documents_app_kind_idx").on(t.appId, t.kind),
  ],
);

/** Every update keeps the superseded title/body and who authored it. */
export const documentRevisions = pgTable(
  "document_revisions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** Principal that authored this (now superseded) version. */
    author: text("author").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("document_revisions_doc_idx").on(t.documentId, t.id)],
);

/** A chat thread the owner has with the assistant about one app (PM-42). */
export const chatThreads = pgTable(
  "chat_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: uuid("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    title: text("title"),
    status: chatThreadStatus("status").notNull().default("idle"),
    /** Set (and refreshed) while the UI has this thread's panel open; drives the runner's poll cadence. */
    uiActiveAt: timestamp("ui_active_at", { withTimezone: true }),
    /** Short lease (PM-42): a runner claimed this thread and is drafting a reply until this time. */
    answeringUntil: timestamp("answering_until", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    ...timestamps,
  },
  (t) => [index("chat_threads_app_idx").on(t.appId, t.updatedAt)],
);

/** One message in a chat thread; an assistant message may carry a proposed issue draft. */
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    role: chatMessageRole("role").notNull(),
    content: text("content").notNull(),
    draft: jsonb("draft").$type<IssueDraft>(),
    /** Set only when `draft` is present; "created" once the owner confirms via create-issue. */
    draftStatus: chatDraftStatus("draft_status"),
    /** Ref of the issue created from this message's draft, once confirmed. */
    draftIssueRef: text("draft_issue_ref"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("chat_messages_thread_idx").on(t.threadId, t.id)],
);

/**
 * A structured change (PM-56) the chat assistant proposed on an assistant message. The owner
 * confirms or rejects it; confirming executes it once via the same services as everywhere else,
 * attributed to the confirming `user:<login>`.
 */
export const chatActions = pgTable(
  "chat_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    messageId: bigint("message_id", { mode: "number" })
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    action: jsonb("action").$type<ProposedAction>().notNull(),
    status: chatActionStatus("status").notNull().default("proposed"),
    /** Set once executed: the issue ref the change applied to, or similar, for display. */
    resultRef: text("result_ref"),
    resultSummary: text("result_summary"),
    /** Principal (always `user:<login>`) that confirmed or rejected this. */
    executedBy: text("executed_by"),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    ...timestamps,
  },
  (t) => [
    index("chat_actions_thread_idx").on(t.threadId, t.id),
    index("chat_actions_message_idx").on(t.messageId),
  ],
);

export const cloudInstanceState = pgEnum("cloud_instance_state", CLOUD_INSTANCE_STATES);

/**
 * An EC2 instance the owner launched as a cloud runner (PM-61). AWS is the source of truth for
 * the instance's real lifecycle; this row records what we launched, its mandatory auto-stop timer
 * (`autoStopAt`, enforced by the daily backstop and by the runner's own idle poweroff), and the
 * notional hourly price used for the start confirmation, the spend estimate and the month-to-date
 * cap check. `sandbox` marks instances created against the in-memory fake EC2 client (local dev
 * and the critical E2E suite) so they are never confused with real spend.
 */
export const cloudInstances = pgTable(
  "cloud_instances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** AWS instance id (e.g. i-0abc…), or a synthetic id in sandbox mode. */
    instanceId: text("instance_id").notNull(),
    name: text("name"),
    instanceType: text("instance_type").notNull(),
    usdPerHour: doublePrecision("usd_per_hour").notNull(),
    region: text("region"),
    state: cloudInstanceState("state").notNull().default("running"),
    /** When the instance must be stopped by at the latest (mandatory timer). */
    autoStopAt: timestamp("auto_stop_at", { withTimezone: true }).notNull(),
    /** Always "user:<login>": only the owner can start instances. */
    launchedBy: text("launched_by").notNull(),
    launchedAt: timestamp("launched_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when stopped or terminated; the running stretch is launchedAt→(stoppedAt ?? now). */
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    sandbox: boolean("sandbox").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("cloud_instances_instance_id_uq").on(t.instanceId),
    index("cloud_instances_state_idx").on(t.state, t.autoStopAt),
  ],
);

/** Global key/value settings (e.g. "runners.paused"). */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type App = typeof apps.$inferSelect;
export type AgentProfile = typeof agentProfiles.$inferSelect;
export type AgentProfileRule = typeof agentProfileRules.$inferSelect;
export type Issue = typeof issues.$inferSelect;
export type Comment = typeof comments.$inferSelect;
export type Activity = typeof activity.$inferSelect;
export type ApiToken = typeof apiTokens.$inferSelect;
export type Runner = typeof runners.$inferSelect;
export type RunnerSample = typeof runnerSamples.$inferSelect;
export type RunnerEvent = typeof runnerEvents.$inferSelect;
export type Run = typeof runs.$inferSelect;
export type RunEvent = typeof runEvents.$inferSelect;
export type Document = typeof documents.$inferSelect;
export type DocumentRevision = typeof documentRevisions.$inferSelect;
export type ChatThread = typeof chatThreads.$inferSelect;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type ChatAction = typeof chatActions.$inferSelect;
export type CloudInstance = typeof cloudInstances.$inferSelect;

export const alertStatus = pgEnum("alert_status", ALERT_STATUSES);

/**
 * Owner alerts (PM-55). One row per firing episode of a condition: `key` identifies the condition
 * (e.g. "runner-offline:macbook"), and at most one row per key may be firing at a time, so a
 * condition notifies once until it clears (then the row is resolved and a resolved notice sent).
 */
export const alerts = pgTable(
  "alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** Path in the web app to open (e.g. "/issues/PM-12"). */
    path: text("path"),
    status: alertStatus("status").notNull().default("firing"),
    firedAt: timestamp("fired_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** Set when the notifier accepted the firing notice; null = delivery failed (retried next check). */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("alerts_firing_key_uq").on(t.key).where(sql`${t.status} = 'firing'`),
    index("alerts_fired_idx").on(t.firedAt),
  ],
);
