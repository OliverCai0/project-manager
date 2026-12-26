/**
 * MCP server exposing the task system to agents (Streamable HTTP, stateless).
 * Every tool calls the same services as the REST API, so auth, validation and
 * activity logging behave identically. Mounted at /api/v1/mcp.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Db } from "@pm/db";
import {
  CreateAppInput,
  CreateCommentInput,
  CreateIssueInput,
  DocKind,
  IssueState,
  RiskLevel,
  RunStatus,
  type TokenScope,
  UpdateIssueInput,
  UpsertDocumentInput,
} from "@pm/shared";
import { z } from "zod";
import { ApiError, fromZod } from "./errors";
import { hasScope, type Principal } from "./principal";
import { listIssueActivity } from "./services/activity";
import { createApp, getAppByKey, listApps } from "./services/apps";
import { getDocument, listDocuments, listRevisions, upsertDocument } from "./services/documents";
import {
  addComment,
  addDependency,
  createIssue,
  listComments,
  listDependencies,
  listIssues,
  listReadyIssues,
  removeDependency,
  resolveIssue,
  updateIssue,
} from "./services/issues";
import { getPauseState, getRun, listRunners, listRuns } from "./services/runs";
import { API_VERSION } from "./version";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});

function errorResult(err: unknown): ToolResult {
  if (err instanceof z.ZodError) err = fromZod(err);
  const msg =
    err instanceof ApiError
      ? `${err.code}: ${err.message}${err.details ? `\n${JSON.stringify(err.details)}` : ""}`
      : "internal error";
  if (!(err instanceof ApiError)) console.error(err);
  return { content: [{ type: "text", text: msg }], isError: true };
}

const ref = z.string().describe('Issue reference, e.g. "PM-12" (or the issue UUID)');
const appKey = z.string().describe('App key, e.g. "PM"');

export function createMcpServer(db: Db, principal: Principal): McpServer {
  const server = new McpServer(
    { name: "project-manager", version: API_VERSION },
    {
      instructions: [
        "Project Manager task system. Apps contain issues referenced like PM-12.",
        "Typical agent loop: next_issues → get_issue → update_issue(state=in_progress, assignee=you) →",
        "do the work → add_comment with evidence (PR link, tests run) → update_issue(state=in_review).",
        "States: backlog, todo, in_progress, in_review, blocked, done, cancelled.",
        "Priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low.",
        "Documents (list_docs / get_doc / upsert_doc) hold each app's north-star, designs, specs and ADRs —",
        "read them before planning work; every save keeps the previous version as a revision.",
        "Every write is attributed to your token's principal and recorded in the activity log.",
      ].join("\n"),
    },
  );

  /** Wrap a handler with a scope check and uniform error handling. */
  const run =
    <A>(scope: TokenScope, fn: (args: A) => Promise<unknown>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        if (!hasScope(principal, scope)) throw new ApiError(403, "forbidden", `Missing scope: ${scope}`);
        return ok(await fn(args));
      } catch (err) {
        return errorResult(err);
      }
    };

  const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool(
    "whoami",
    {
      description: "Return the principal (identity and scopes) this connection acts as.",
      annotations: readOnly,
    },
    run("read", async () => principal),
  );

  // ---------- apps ----------
  server.registerTool(
    "list_apps",
    { description: "List all apps (products) managed by the system.", annotations: readOnly },
    run("read", async () => listApps(db)),
  );

  server.registerTool(
    "get_app",
    { description: "Get one app by key.", inputSchema: { appKey }, annotations: readOnly },
    run("read", async ({ appKey }: { appKey: string }) => getAppByKey(db, appKey)),
  );

  server.registerTool(
    "create_app",
    {
      description: "Create a new app. Key: 2–10 uppercase letters/digits (used in issue refs).",
      inputSchema: CreateAppInput.shape,
      annotations: write,
    },
    run("write", async (args: unknown) => createApp(db, principal.id, CreateAppInput.parse(args))),
  );

  // ---------- documents ----------
  server.registerTool(
    "list_docs",
    {
      description:
        "List an app's documents (north_star, design, spec, adr, note), optionally filtered by kind, tag or a text query.",
      inputSchema: {
        appKey,
        kind: DocKind.optional(),
        tag: z.string().optional(),
        q: z.string().optional().describe("Case-insensitive substring match on slug, title and body"),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: readOnly,
    },
    run("read", async (a: { appKey: string; kind?: DocKind; tag?: string; q?: string; limit?: number }) =>
      listDocuments(db, a.appKey, { kind: a.kind, tag: a.tag, q: a.q, limit: a.limit ?? 50 }),
    ),
  );

  server.registerTool(
    "get_doc",
    {
      description: "Get one document by app key and slug, including its full markdown body.",
      inputSchema: { appKey, slug: z.string().describe('Document slug, e.g. "vision"') },
      annotations: readOnly,
    },
    run("read", async ({ appKey, slug }: { appKey: string; slug: string }) => {
      const doc = await getDocument(db, appKey, slug);
      const revisions = await listRevisions(db, appKey, slug);
      return { ...doc, revisionCount: revisions.length };
    }),
  );

  server.registerTool(
    "upsert_doc",
    {
      description:
        "Create or update a document by slug. Updates keep the previous version as a revision; the write is attributed to your principal.",
      inputSchema: { appKey, ...UpsertDocumentInput.shape },
      annotations: write,
    },
    run("write", async (args: { appKey: string } & Record<string, unknown>) => {
      const { appKey: key, ...rest } = args;
      return upsertDocument(db, principal.id, key, UpsertDocumentInput.parse(rest));
    }),
  );

  // ---------- issues ----------
  server.registerTool(
    "list_issues",
    {
      description:
        "List issues in an app, optionally filtered by state(s), priority, risk, label(s) (AND), " +
        "assignee, parent and free-text `q` (title matches rank first).",
      inputSchema: {
        appKey,
        state: z.array(IssueState).optional(),
        priority: z.number().int().min(0).max(4).optional(),
        risk: RiskLevel.optional(),
        label: z.array(z.string()).optional().describe("Issue must carry every given label"),
        assignee: z.string().optional(),
        parent: ref.optional().describe("Only direct sub-issues of this parent"),
        q: z.string().optional().describe("Full-text search over title, description and acceptance criteria"),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: readOnly,
    },
    run(
      "read",
      async (a: {
        appKey: string;
        state?: IssueState[];
        priority?: number;
        risk?: RiskLevel;
        label?: string[];
        assignee?: string;
        parent?: string;
        q?: string;
        limit?: number;
      }) =>
        listIssues(db, a.appKey, {
          state: a.state,
          priority: a.priority,
          risk: a.risk,
          label: a.label,
          assignee: a.assignee,
          parent: a.parent,
          q: a.q,
          limit: a.limit ?? 50,
        }),
    ),
  );

  server.registerTool(
    "next_issues",
    {
      description:
        "Issues ready to start: state=todo, unassigned (or assigned to `assignee`), all blockers done. Highest priority first.",
      inputSchema: {
        appKey,
        assignee: z.string().optional().describe("Also include issues already assigned to this principal"),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: readOnly,
    },
    run("read", async (a: { appKey: string; assignee?: string; limit?: number }) =>
      listReadyIssues(db, a.appKey, { assignee: a.assignee, limit: a.limit }),
    ),
  );

  server.registerTool(
    "get_issue",
    {
      description: "Get an issue with its comments and blocking dependencies.",
      inputSchema: { ref },
      annotations: readOnly,
    },
    run("read", async ({ ref }: { ref: string }) => {
      const issue = await resolveIssue(db, ref);
      const [comments, deps] = await Promise.all([listComments(db, ref), listDependencies(db, ref)]);
      return {
        ...issue,
        comments,
        blockedBy: deps.blockedBy.map((b) => ({ ref: b.ref, title: b.title, state: b.state })),
      };
    }),
  );

  server.registerTool(
    "create_issue",
    {
      description:
        "Create an issue. Include acceptanceCriteria that a test can verify. Use parentRef for sub-issues.",
      inputSchema: { appKey, ...CreateIssueInput.shape },
      annotations: write,
    },
    run("write", async (args: { appKey: string } & Record<string, unknown>) => {
      const { appKey: key, ...rest } = args;
      return createIssue(db, principal.id, key, CreateIssueInput.parse(rest));
    }),
  );

  server.registerTool(
    "update_issue",
    {
      description:
        "Update fields of an issue (state, assignee, priority, description, ...). Only given fields change.",
      inputSchema: { ref, ...UpdateIssueInput.shape },
      annotations: write,
    },
    run("write", async (args: { ref: string } & Record<string, unknown>) => {
      const { ref: r, ...rest } = args;
      return updateIssue(db, principal.id, r, UpdateIssueInput.parse(rest));
    }),
  );

  // ---------- comments ----------
  server.registerTool(
    "add_comment",
    {
      description: "Comment on an issue (progress notes, evidence, PR links, questions for the owner).",
      inputSchema: { ref, ...CreateCommentInput.shape },
      annotations: write,
    },
    run("write", async ({ ref, body }: { ref: string; body: string }) =>
      addComment(db, principal.id, ref, CreateCommentInput.parse({ body })),
    ),
  );

  // ---------- dependencies ----------
  server.registerTool(
    "add_dependency",
    {
      description: "Mark `ref` as blocked by `blockedByRef`. Cycles are rejected.",
      inputSchema: { ref, blockedByRef: ref },
      annotations: write,
    },
    run("write", async ({ ref, blockedByRef }: { ref: string; blockedByRef: string }) =>
      addDependency(db, principal.id, ref, blockedByRef),
    ),
  );

  server.registerTool(
    "remove_dependency",
    {
      description: "Remove a blocking dependency.",
      inputSchema: { ref, blockedByRef: ref },
      annotations: { ...write, destructiveHint: true },
    },
    run("write", async ({ ref, blockedByRef }: { ref: string; blockedByRef: string }) =>
      removeDependency(db, principal.id, ref, blockedByRef),
    ),
  );

  // ---------- activity ----------
  server.registerTool(
    "get_issue_activity",
    {
      description: "Audit log for an issue (who changed what, when).",
      inputSchema: { ref },
      annotations: readOnly,
    },
    run("read", async ({ ref }: { ref: string }) => {
      const issue = await resolveIssue(db, ref);
      return listIssueActivity(db, issue.id);
    }),
  );

  // ---------- runs & runners (PM-56): read-only, so a read-scoped chat token can answer ----------
  server.registerTool(
    "list_runs",
    {
      description: "List recent agent runs, optionally filtered by issue ref or status.",
      inputSchema: {
        issueRef: ref.optional(),
        status: RunStatus.array().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: readOnly,
    },
    run("read", async (a: { issueRef?: string; status?: RunStatus[]; limit?: number }) =>
      listRuns(db, { issueRef: a.issueRef, status: a.status, limit: a.limit ?? 50 }),
    ),
  );

  server.registerTool(
    "get_run",
    {
      description: "Get one agent run by id.",
      inputSchema: { runId: z.string().describe("Run id") },
      annotations: readOnly,
    },
    run("read", async ({ runId }: { runId: string }) => getRun(db, runId)),
  );

  server.registerTool(
    "list_runners",
    { description: "List known runners and their last heartbeat/status.", annotations: readOnly },
    run("read", async () => listRunners(db)),
  );

  server.registerTool(
    "get_pause_state",
    {
      description: "Whether work claiming is globally paused, and why.",
      annotations: readOnly,
    },
    run("read", async () => getPauseState(db)),
  );

  return server;
}

/** Handle one MCP HTTP request statelessly (new server + transport per request; fine on serverless). */
export async function handleMcpRequest(req: Request, db: Db, principal: Principal): Promise<Response> {
  const server = createMcpServer(db, principal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // JSON responses are fully materialized, so it's safe to close.
    void server.close();
  }
}
