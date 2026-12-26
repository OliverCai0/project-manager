import type {
  ChatActionStatus,
  ChatMessageRole,
  ChatThreadStatus,
  CreateAppInput,
  CreateCommentInput,
  CreateIssueInput,
  DraftStatus,
  IssueDraft,
  IssueState,
  ProposedAction,
  ResolvedAgentProfile,
  RiskLevel,
  RunnerCommand,
  RunnerEventInput,
  RunnerStatsInput as RunnerStats,
  TrustLevel,
  UpdateAppInput,
  UpdateIssueInput,
} from "@pm/shared";

export type {
  IssueDraft,
  ProposedAction,
  ResolvedAgentProfile,
  RunnerCommand,
  RunnerEventInput as RunnerHeartbeatEventInput,
  RunnerStatsInput as RunnerStats,
} from "@pm/shared";

/** Wire types (dates are ISO strings over JSON). */
export interface App {
  id: string;
  key: string;
  name: string;
  description: string | null;
  repoUrl: string | null;
  defaultBranch: string;
  trustLevel: TrustLevel;
  issueCounter: number;
  createdAt: string;
  updatedAt: string;
}

export interface Issue {
  id: string;
  ref: string;
  appId: string;
  appKey: string;
  number: number;
  title: string;
  description: string | null;
  acceptanceCriteria: string | null;
  state: IssueState;
  priority: number;
  riskLevel: RiskLevel;
  labels: string[];
  parentId: string | null;
  assignee: string | null;
  attemptCount: number;
  infraCancelCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface Comment {
  id: string;
  issueId: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface Document {
  id: string;
  appId: string;
  appKey: string;
  slug: string;
  title: string;
  kind: string;
  body: string;
  status: string;
  tags: string[];
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatThread {
  id: string;
  appId: string;
  appKey: string;
  title: string | null;
  status: ChatThreadStatus;
  uiActiveAt: string | null;
  answeringUntil: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: number;
  threadId: string;
  role: ChatMessageRole;
  content: string;
  draft: IssueDraft | null;
  draftStatus: DraftStatus | null;
  draftIssueRef: string | null;
  /** Structured changes proposed on this message (PM-56), each confirmed/rejected independently. */
  actions: ChatAction[];
  createdBy: string;
  createdAt: string;
}

export interface ChatAction {
  id: string;
  threadId: string;
  messageId: number;
  action: ProposedAction;
  status: ChatActionStatus;
  resultRef: string | null;
  resultSummary: string | null;
  executedBy: string | null;
  executedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ActivityEntry {
  id: number;
  actor: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export type RunStatus = "claimed" | "running" | "succeeded" | "failed" | "cancelled" | "expired";

export interface Run {
  id: string;
  issueId: string;
  appId: string;
  runnerId: string | null;
  agent: string;
  status: RunStatus;
  attempt: number;
  leaseExpiresAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  branch: string | null;
  prUrl: string | null;
  summary: string | null;
  error: string | null;
  usage: RunUsage | null;
  /** Agent profile name and model resolved at claim time (PM-38). */
  profile: string | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A run joined with its issue/runner for display (GET /runs). */
export interface RunWithIssue extends Run {
  runnerName: string | null;
  issueRef: string;
  issueTitle: string;
}

export interface RunEventInput {
  type: "log" | "message" | "tool" | "status" | "error" | "validation";
  message: string;
  data?: Record<string, unknown>;
}

/** Token/cost usage for one model; the cost is notional (PM-66: runs use the subscription). */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  durationMs?: number;
}

/** Usage keyed by model name, so steps using different models stay distinguishable (PM-66). */
export type RunUsage = Record<string, ModelUsage>;

export class PmApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface PmClientOptions {
  /** e.g. https://project-manager.vercel.app */
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

/** Typed client for the Project Manager API. Intended for agents, runners and scripts. */
export class PmClient {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly opts: PmClientOptions) {
    this.base = `${opts.baseUrl.replace(/\/$/, "")}/api/v1`;
    this.f = opts.fetch ?? fetch;
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.opts.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: { code: string; message: string; details?: unknown };
    };
    if (!res.ok) {
      const e = json.error ?? { code: "http_error", message: res.statusText };
      throw new PmApiError(res.status, e.code, e.message, e.details);
    }
    return json as T;
  }

  health() {
    return this.req<{ ok: boolean; version: string }>("GET", "/health");
  }
  me() {
    return this.req<{ id: string; kind: string; scopes: string[] }>("GET", "/me");
  }

  // apps
  async listApps() {
    return (await this.req<{ apps: App[] }>("GET", "/apps")).apps;
  }
  getApp(key: string) {
    return this.req<App>("GET", `/apps/${encodeURIComponent(key)}`);
  }
  createApp(input: Partial<CreateAppInput> & Pick<CreateAppInput, "key" | "name">) {
    return this.req<App>("POST", "/apps", input);
  }
  updateApp(key: string, input: UpdateAppInput) {
    return this.req<App>("PATCH", `/apps/${encodeURIComponent(key)}`, input);
  }

  // issues
  async listIssues(
    appKey: string,
    q: {
      state?: IssueState[];
      priority?: number;
      risk?: RiskLevel;
      /** AND semantics: an issue must carry every given label. */
      label?: string[];
      assignee?: string;
      /** Parent issue ref; lists its direct sub-issues. */
      parent?: string;
      /** Full-text search over title/description/acceptance criteria; title matches rank first. */
      q?: string;
      limit?: number;
    } = {},
  ) {
    const params = new URLSearchParams();
    if (q.state?.length) params.set("state", q.state.join(","));
    if (q.priority !== undefined) params.set("priority", String(q.priority));
    if (q.risk) params.set("risk", q.risk);
    for (const label of q.label ?? []) params.append("label", label);
    if (q.assignee) params.set("assignee", q.assignee);
    if (q.parent) params.set("parent", q.parent);
    if (q.q) params.set("q", q.q);
    if (q.limit) params.set("limit", String(q.limit));
    const qs = params.size ? `?${params}` : "";
    return (await this.req<{ issues: Issue[] }>("GET", `/apps/${encodeURIComponent(appKey)}/issues${qs}`))
      .issues;
  }
  /** Issues ready to start: todo, unassigned (or assigned to `assignee`), all blockers done. */
  async listReadyIssues(appKey: string, q: { assignee?: string; limit?: number } = {}) {
    const params = new URLSearchParams();
    if (q.assignee) params.set("assignee", q.assignee);
    if (q.limit) params.set("limit", String(q.limit));
    const qs = params.size ? `?${params}` : "";
    return (
      await this.req<{ issues: Issue[] }>("GET", `/apps/${encodeURIComponent(appKey)}/issues/ready${qs}`)
    ).issues;
  }
  getIssue(ref: string) {
    return this.req<Issue>("GET", `/issues/${encodeURIComponent(ref)}`);
  }
  createIssue(appKey: string, input: Partial<CreateIssueInput> & Pick<CreateIssueInput, "title">) {
    return this.req<Issue>("POST", `/apps/${encodeURIComponent(appKey)}/issues`, input);
  }
  updateIssue(ref: string, input: UpdateIssueInput) {
    return this.req<Issue>("PATCH", `/issues/${encodeURIComponent(ref)}`, input);
  }

  // comments
  async listComments(ref: string) {
    return (await this.req<{ comments: Comment[] }>("GET", `/issues/${encodeURIComponent(ref)}/comments`))
      .comments;
  }
  addComment(ref: string, input: CreateCommentInput) {
    return this.req<Comment>("POST", `/issues/${encodeURIComponent(ref)}/comments`, input);
  }

  // dependencies
  listDependencies(ref: string) {
    return this.req<{ blockedBy: Issue[] }>("GET", `/issues/${encodeURIComponent(ref)}/dependencies`);
  }
  addDependency(ref: string, blockedByRef: string) {
    return this.req<{ blockedBy: Issue[] }>("POST", `/issues/${encodeURIComponent(ref)}/dependencies`, {
      blockedByRef,
    });
  }
  removeDependency(ref: string, blockedByRef: string) {
    return this.req<{ blockedBy: Issue[] }>(
      "DELETE",
      `/issues/${encodeURIComponent(ref)}/dependencies/${encodeURIComponent(blockedByRef)}`,
    );
  }

  // runners & runs
  /** Recent runs, newest first, optionally scoped to an issue or a set of statuses. */
  async listRuns(q: { issueRef?: string; status?: RunStatus[]; limit?: number } = {}) {
    const params = new URLSearchParams();
    if (q.issueRef) params.set("issue", q.issueRef);
    if (q.status?.length) params.set("status", q.status.join(","));
    if (q.limit) params.set("limit", String(q.limit));
    const qs = params.size ? `?${params}` : "";
    return (await this.req<{ runs: RunWithIssue[] }>("GET", `/runs${qs}`)).runs;
  }
  runnerHeartbeat(input: {
    name: string;
    hostname?: string;
    capabilities?: string[];
    version?: string;
    stats?: RunnerStats;
    lastPreflightProblem?: string | null;
    /** Acknowledges a command delivered by a previous heartbeat response (PM-57). */
    ack?: RunnerCommand;
    /** Structured events to append to this runner's event feed (PM-57); redacted server-side. */
    events?: RunnerEventInput[];
  }) {
    return this.req<{
      runner: unknown;
      paused: boolean;
      reason?: string;
      /** Owner-requested: finish the current run, claim nothing new (PM-57). */
      draining: boolean;
      /** A command awaiting acknowledgement, or null (PM-57). */
      command: { type: RunnerCommand; issuedAt: string | null } | null;
    }>("POST", "/runners/heartbeat", input);
  }
  getPause() {
    return this.req<{ paused: boolean; reason?: string }>("GET", "/settings/pause");
  }
  claimRun(input: { runnerName: string; appKeys: string[]; agent?: string }) {
    return this.req<{
      run: Run | null;
      issue: Issue | null;
      paused: boolean;
      profile?: ResolvedAgentProfile;
    }>("POST", "/runs/claim", input);
  }
  heartbeatRun(runId: string, input: { status?: "claimed" | "running"; branch?: string } = {}) {
    return this.req<{ run: Run; continue: boolean; paused: boolean }>(
      "POST",
      `/runs/${runId}/heartbeat`,
      input,
    );
  }
  appendRunEvents(runId: string, events: RunEventInput[]) {
    return this.req<{ appended: number }>("POST", `/runs/${runId}/events`, { events });
  }
  finishRun(
    runId: string,
    input: {
      status: "succeeded" | "failed" | "cancelled";
      summary?: string;
      error?: string;
      branch?: string;
      prUrl?: string;
      usage?: RunUsage;
    },
  ) {
    return this.req<Run>("POST", `/runs/${runId}/finish`, input);
  }
  /** Additively merges usage into a run regardless of status (PM-66: e.g. the PR keeper's
   *  conflict-resolution step, which runs after the run that opened the PR has finished). */
  addRunUsage(runId: string, usage: RunUsage) {
    return this.req<Run>("POST", `/runs/${runId}/usage`, { usage });
  }

  // documents
  async listDocuments(
    appKey: string,
    q: { kind?: string; status?: string; tag?: string; q?: string; limit?: number } = {},
  ) {
    const params = new URLSearchParams();
    if (q.kind) params.set("kind", q.kind);
    if (q.status) params.set("status", q.status);
    if (q.tag) params.set("tag", q.tag);
    if (q.q) params.set("q", q.q);
    if (q.limit) params.set("limit", String(q.limit));
    const qs = params.size ? `?${params}` : "";
    return (await this.req<{ documents: Document[] }>("GET", `/apps/${encodeURIComponent(appKey)}/docs${qs}`))
      .documents;
  }
  getDocument(appKey: string, slug: string) {
    return this.req<Document>("GET", `/apps/${encodeURIComponent(appKey)}/docs/${encodeURIComponent(slug)}`);
  }

  // chat (PM-42)
  async listChatThreads(appKey: string) {
    return (
      await this.req<{ threads: ChatThread[] }>("GET", `/apps/${encodeURIComponent(appKey)}/chat/threads`)
    ).threads;
  }
  createChatThread(appKey: string, input: { title?: string } = {}) {
    return this.req<ChatThread>("POST", `/apps/${encodeURIComponent(appKey)}/chat/threads`, input);
  }
  getChatThread(threadId: string) {
    return this.req<ChatThread>("GET", `/chat/threads/${encodeURIComponent(threadId)}`);
  }
  setChatThreadActive(threadId: string, active: boolean) {
    return this.req<ChatThread>("PATCH", `/chat/threads/${encodeURIComponent(threadId)}/active`, { active });
  }
  async listChatMessages(threadId: string, after = 0) {
    const qs = after ? `?after=${after}` : "";
    return (
      await this.req<{ messages: ChatMessage[] }>(
        "GET",
        `/chat/threads/${encodeURIComponent(threadId)}/messages${qs}`,
      )
    ).messages;
  }
  postChatMessage(
    threadId: string,
    input: { role: ChatMessageRole; content: string; draft?: IssueDraft; actions?: ProposedAction[] },
  ) {
    return this.req<ChatMessage>("POST", `/chat/threads/${encodeURIComponent(threadId)}/messages`, input);
  }
  createIssueFromDraft(threadId: string, messageId: number) {
    return this.req<{ issue: Issue; dependenciesAdded: string[]; dependenciesUnresolved: string[] }>(
      "POST",
      `/chat/threads/${encodeURIComponent(threadId)}/messages/${messageId}/create-issue`,
      {},
    );
  }
  /** Runner-side: claim the oldest thread awaiting a reply across these apps (PM-42). */
  claimChatThread(input: { runnerName: string; appKeys: string[] }) {
    return this.req<{ thread: ChatThread | null; messages: ChatMessage[]; chatActive: boolean }>(
      "POST",
      "/chat/threads/claim",
      input,
    );
  }
  /** Owner confirmation of a proposed action (PM-56); executes exactly once. */
  confirmChatAction(actionId: string) {
    return this.req<{ action: ChatAction; alreadyExecuted: boolean }>(
      "POST",
      `/chat/actions/${encodeURIComponent(actionId)}/confirm`,
      {},
    );
  }
  /** Owner rejection of a proposed action (PM-56); leaves data unchanged. */
  rejectChatAction(actionId: string) {
    return this.req<ChatAction>("POST", `/chat/actions/${encodeURIComponent(actionId)}/reject`, {});
  }

  // activity
  async listActivity(ref: string) {
    return (
      await this.req<{ activity: ActivityEntry[] }>("GET", `/issues/${encodeURIComponent(ref)}/activity`)
    ).activity;
  }
}
