import type {
  CreateAppInput,
  CreateCommentInput,
  CreateIssueInput,
  IssueState,
  RiskLevel,
  TrustLevel,
  UpdateAppInput,
  UpdateIssueInput,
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

export interface ActivityEntry {
  id: number;
  actor: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
}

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
  async listIssues(appKey: string, q: { state?: IssueState[]; assignee?: string; limit?: number } = {}) {
    const params = new URLSearchParams();
    if (q.state?.length) params.set("state", q.state.join(","));
    if (q.assignee) params.set("assignee", q.assignee);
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

  // activity
  async listActivity(ref: string) {
    return (
      await this.req<{ activity: ActivityEntry[] }>("GET", `/issues/${encodeURIComponent(ref)}/activity`)
    ).activity;
  }
}
