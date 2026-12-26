import { apiTokens, type Db, hashToken } from "@pm/db";
import {
  AddDependencyInput,
  AddRunUsageInput,
  AppendRunEventsInput,
  ClaimChatThreadInput,
  ClaimRunInput,
  CreateAgentProfileInput,
  CreateAppInput,
  CreateChatMessageInput,
  CreateChatThreadInput,
  CreateCommentInput,
  CreateDocumentInput,
  CreateIssueInput,
  CreateProfileRuleInput,
  FinishRunInput,
  IssueRunnerCommandInput,
  ListDocumentsQuery,
  ListIssuesQuery,
  RunHeartbeatInput,
  RunnerHeartbeatInput,
  RunStatus,
  SetChatThreadActiveInput,
  SetPauseInput,
  StartInstanceInput,
  type TokenScope,
  UpdateAgentProfileInput,
  UpdateAppInput,
  UpdateDocumentInput,
  UpdateIssueInput,
  UpdateProfileRuleInput,
} from "@pm/shared";
import { and, eq, isNull } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import type { ZodType } from "zod";
import { ApiError, fromZod } from "./errors";
import { handleMcpRequest } from "./mcp";
import { hasScope, type Principal } from "./principal";
import { listIssueActivity } from "./services/activity";
import { checkAlerts, listAlerts, type Notifier, notifierFromEnv } from "./services/alerts";
import {
  countIssuesByState,
  createApp as createAppRecord,
  getAppByKey,
  listApps,
  updateApp,
} from "./services/apps";
import {
  claimChatThread,
  confirmChatAction,
  createChatThread,
  createIssueFromDraft,
  getChatThread,
  listChatMessages,
  listChatThreads,
  postChatMessage,
  rejectChatAction,
  setChatThreadActive,
} from "./services/chat";
import { computeDigest, maybeSendDigest } from "./services/digest";
import {
  createDocument,
  getDocument,
  listDocuments,
  listRevisions,
  updateDocument,
} from "./services/documents";
import { computeInbox } from "./services/inbox";
import {
  type AwsInfraConfig,
  type Ec2Client,
  listInstances,
  startInstance,
  stopExpiredInstances,
  stopInstance,
  terminateInstance,
} from "./services/infra";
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
import { computeMetrics } from "./services/metrics";
import {
  createAgentProfile,
  createProfileRule,
  deleteAgentProfile,
  deleteProfileRule,
  listAgentProfiles,
  listProfileRules,
  updateAgentProfile,
  updateProfileRule,
} from "./services/profiles";
import {
  addRunUsage,
  appendRunEvents,
  claimRun,
  finishRun,
  getPauseState,
  getRun,
  heartbeatRun,
  issueRunnerCommand,
  listRunEvents,
  listRunnerEvents,
  listRunners,
  listRuns,
  runnerHeartbeat,
  setPauseState,
} from "./services/runs";
import { CreateTokenInput, createToken, listTokens, revokeToken } from "./services/tokens";
import { type SseOptions, streamChatMessages, streamRunEvents } from "./sse";
import { API_VERSION } from "./version";

export { API_VERSION } from "./version";

export interface CreateApiOptions {
  /** Returns the DB lazily so routes that don't need it (health) work without DATABASE_URL. */
  getDb: () => Db;
  /** Resolve a browser session (e.g. Auth.js) into a principal. Optional. */
  getSessionPrincipal?: (req: Request) => Promise<Principal | null>;
  basePath?: string;
  /** Tuning for the run-events SSE stream (tests use tiny values). */
  sse?: SseOptions;
  /**
   * Delivers owner alerts (PM-55). Defaults to ntfy when NTFY_TOPIC_URL is set; otherwise alerts are
   * still recorded (and shown in the UI) but delivery is reported as failed and retried next check.
   */
  getNotifier?: () => Notifier;
  /**
   * AWS cloud-runner configuration (PM-61), or null when AWS env is not set. When null the
   * Infrastructure page shows "AWS not set up" and every action is refused.
   */
  getAwsInfraConfig?: () => AwsInfraConfig | null;
  /**
   * The EC2 client for cloud-runner lifecycle actions (PM-61). Null when AWS is not configured.
   * Everything is built against an injectable client so production can use the real AWS client
   * (PM-59 OIDC role) while dev/CI/tests use the in-memory fake — no spend without opting in.
   */
  getEc2Client?: () => Ec2Client | null;
}

type Env = { Variables: { principal: Principal } };

function parse<T>(schema: ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw fromZod(r.error);
  return r.data;
}

async function jsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new ApiError(400, "bad_request", "Request body must be valid JSON");
  }
}

export function createApi(opts: CreateApiOptions) {
  const app = new Hono<Env>().basePath(opts.basePath ?? "/api/v1");

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
  });

  app.notFound((c) => c.json({ error: { code: "not_found", message: "Route not found" } }, 404));

  // ---- public ----
  app.get("/health", (c) => c.json({ ok: true, version: API_VERSION }));

  // ---- authentication ----
  const authenticate: MiddlewareHandler<Env> = async (c, next) => {
    const header = c.req.header("authorization");
    if (header?.startsWith("Bearer ")) {
      const token = header.slice(7).trim();
      const db = opts.getDb();
      const [row] = await db
        .select()
        .from(apiTokens)
        .where(and(eq(apiTokens.tokenHash, hashToken(token)), isNull(apiTokens.revokedAt)))
        .limit(1);
      if (!row) throw new ApiError(401, "unauthorized", "Invalid or revoked token");
      // best-effort usage tracking; never fail the request on it
      db.update(apiTokens)
        .set({ lastUsedAt: new Date() })
        .where(eq(apiTokens.id, row.id))
        .catch(() => {});
      c.set("principal", { id: row.principal, kind: "token", scopes: row.scopes as TokenScope[] });
      return next();
    }
    const session = await opts.getSessionPrincipal?.(c.req.raw);
    if (session) {
      c.set("principal", session);
      return next();
    }
    throw new ApiError(401, "unauthorized", "Authentication required");
  };

  const requireScope =
    (scope: TokenScope): MiddlewareHandler<Env> =>
    async (c, next) => {
      if (!hasScope(c.get("principal"), scope)) {
        throw new ApiError(403, "forbidden", `Missing scope: ${scope}`);
      }
      return next();
    };

  const read = requireScope("read");
  const write = requireScope("write");
  const admin = requireScope("admin");
  const alertsScope = requireScope("alerts");

  app.use("*", async (c, next) => {
    if (c.req.path.endsWith("/health")) return next();
    return authenticate(c, next);
  });

  app.get("/me", (c) => c.json(c.get("principal")));

  // ---- apps ----
  app.get("/apps", read, async (c) => c.json({ apps: await listApps(opts.getDb()) }));

  app.post("/apps", write, async (c) => {
    const input = parse(CreateAppInput, await jsonBody(c));
    return c.json(await createAppRecord(opts.getDb(), c.get("principal").id, input), 201);
  });

  app.get("/apps/:key", read, async (c) => {
    const db = opts.getDb();
    const record = await getAppByKey(db, c.req.param("key"));
    return c.json({ ...record, issueCounts: await countIssuesByState(db, record.id) });
  });

  app.patch("/apps/:key", write, async (c) => {
    const input = parse(UpdateAppInput, await jsonBody(c));
    return c.json(await updateApp(opts.getDb(), c.get("principal").id, c.req.param("key"), input));
  });

  // ---- documents ----
  app.get("/apps/:key/docs", read, async (c) => {
    const q = parse(ListDocumentsQuery, c.req.query());
    return c.json({ documents: await listDocuments(opts.getDb(), c.req.param("key"), q) });
  });

  app.post("/apps/:key/docs", write, async (c) => {
    const input = parse(CreateDocumentInput, await jsonBody(c));
    return c.json(await createDocument(opts.getDb(), c.get("principal").id, c.req.param("key"), input), 201);
  });

  app.get("/apps/:key/docs/:slug", read, async (c) =>
    c.json(await getDocument(opts.getDb(), c.req.param("key"), c.req.param("slug"))),
  );

  app.patch("/apps/:key/docs/:slug", write, async (c) => {
    const input = parse(UpdateDocumentInput, await jsonBody(c));
    return c.json(
      await updateDocument(
        opts.getDb(),
        c.get("principal").id,
        c.req.param("key"),
        c.req.param("slug"),
        input,
      ),
    );
  });

  app.get("/apps/:key/docs/:slug/revisions", read, async (c) =>
    c.json({ revisions: await listRevisions(opts.getDb(), c.req.param("key"), c.req.param("slug")) }),
  );

  // ---- issues ----
  app.get("/apps/:key/issues", read, async (c) => {
    // state and label are repeatable (?label=a&label=b) and/or comma-separated
    const raw: Record<string, unknown> = { ...c.req.query() };
    for (const key of ["state", "label"] as const) {
      const values = c.req.queries(key);
      if (values) raw[key] = values;
    }
    const q = parse(ListIssuesQuery, raw);
    return c.json({ issues: await listIssues(opts.getDb(), c.req.param("key"), q) });
  });

  app.get("/apps/:key/issues/ready", read, async (c) => {
    const limit = Number(c.req.query("limit") ?? 20);
    const issues = await listReadyIssues(opts.getDb(), c.req.param("key"), {
      assignee: c.req.query("assignee"),
      limit: Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 50) : 20,
    });
    return c.json({ issues });
  });

  app.post("/apps/:key/issues", write, async (c) => {
    const input = parse(CreateIssueInput, await jsonBody(c));
    return c.json(await createIssue(opts.getDb(), c.get("principal").id, c.req.param("key"), input), 201);
  });

  app.get("/issues/:ref", read, async (c) => c.json(await resolveIssue(opts.getDb(), c.req.param("ref"))));

  app.patch("/issues/:ref", write, async (c) => {
    const input = parse(UpdateIssueInput, await jsonBody(c));
    // Resetting attemptCount or infraCancelCount (e.g. when manually unblocking an issue) is
    // admin/owner-only (PM-46, PM-51); every other field just needs write.
    if (
      (input.attemptCount !== undefined || input.infraCancelCount !== undefined) &&
      !hasScope(c.get("principal"), "admin")
    ) {
      throw new ApiError(
        403,
        "forbidden",
        "Missing scope: admin (resetting attemptCount/infraCancelCount is admin-only)",
      );
    }
    return c.json(await updateIssue(opts.getDb(), c.get("principal").id, c.req.param("ref"), input));
  });

  // ---- comments ----
  app.get("/issues/:ref/comments", read, async (c) =>
    c.json({ comments: await listComments(opts.getDb(), c.req.param("ref")) }),
  );

  app.post("/issues/:ref/comments", write, async (c) => {
    const input = parse(CreateCommentInput, await jsonBody(c));
    return c.json(await addComment(opts.getDb(), c.get("principal").id, c.req.param("ref"), input), 201);
  });

  // ---- dependencies ----
  app.get("/issues/:ref/dependencies", read, async (c) =>
    c.json(await listDependencies(opts.getDb(), c.req.param("ref"))),
  );

  app.post("/issues/:ref/dependencies", write, async (c) => {
    const input = parse(AddDependencyInput, await jsonBody(c));
    return c.json(
      await addDependency(opts.getDb(), c.get("principal").id, c.req.param("ref"), input.blockedByRef),
      201,
    );
  });

  app.delete("/issues/:ref/dependencies/:blockedByRef", write, async (c) =>
    c.json(
      await removeDependency(
        opts.getDb(),
        c.get("principal").id,
        c.req.param("ref"),
        c.req.param("blockedByRef"),
      ),
    ),
  );

  // ---- activity ----
  app.get("/issues/:ref/activity", read, async (c) => {
    const issue = await resolveIssue(opts.getDb(), c.req.param("ref"));
    return c.json({ activity: await listIssueActivity(opts.getDb(), issue.id) });
  });

  // ---- chat (PM-42) ----
  app.get("/apps/:key/chat/threads", read, async (c) =>
    c.json({ threads: await listChatThreads(opts.getDb(), c.req.param("key")) }),
  );

  app.post("/apps/:key/chat/threads", write, async (c) => {
    const input = parse(CreateChatThreadInput, await jsonBody(c));
    return c.json(
      await createChatThread(opts.getDb(), c.get("principal").id, c.req.param("key"), input),
      201,
    );
  });

  app.get("/chat/threads/:id", read, async (c) =>
    c.json(await getChatThread(opts.getDb(), c.req.param("id"))),
  );

  app.patch("/chat/threads/:id/active", write, async (c) => {
    const input = parse(SetChatThreadActiveInput, await jsonBody(c));
    return c.json(await setChatThreadActive(opts.getDb(), c.req.param("id"), input));
  });

  app.get("/chat/threads/:id/messages", read, async (c) => {
    const after = Number(c.req.query("after") ?? 0) || 0;
    return c.json({ messages: await listChatMessages(opts.getDb(), c.req.param("id"), after) });
  });

  app.post("/chat/threads/:id/messages", write, async (c) => {
    const input = parse(CreateChatMessageInput, await jsonBody(c));
    return c.json(await postChatMessage(opts.getDb(), c.get("principal").id, c.req.param("id"), input), 201);
  });

  // Live stream for one thread. Hobby-safe SSE; same bounded-window/reconnect pattern as PM-17.
  app.get("/chat/threads/:id/messages/stream", read, async (c) => {
    const db = opts.getDb();
    const threadId = c.req.param("id");
    await getChatThread(db, threadId); // 404 as JSON before committing to a stream
    const resume = c.req.header("last-event-id") ?? c.req.query("after");
    const after = Number(resume ?? 0) || 0;
    return c.newResponse(streamChatMessages(db, threadId, after, opts.sse, c.req.raw.signal), 200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
  });

  // Owner confirmation (AC: no issue is created without it): creates the issue via the same
  // service as everywhere else and best-effort resolves the draft's suggested dependencies.
  app.post("/chat/threads/:id/messages/:messageId/create-issue", write, async (c) => {
    const messageId = Number(c.req.param("messageId"));
    if (!Number.isInteger(messageId)) throw new ApiError(400, "bad_request", "Invalid message id");
    return c.json(
      await createIssueFromDraft(opts.getDb(), c.get("principal").id, c.req.param("id"), messageId),
      201,
    );
  });

  // Runner-side: claim the oldest thread awaiting a reply across these apps.
  app.post("/chat/threads/claim", write, async (c) => {
    const input = parse(ClaimChatThreadInput, await jsonBody(c));
    return c.json(await claimChatThread(opts.getDb(), input));
  });

  // Owner confirmation of a proposed action (PM-56): the service itself re-checks `user:`
  // and is idempotent under concurrent confirms — exactly one execution either way.
  app.post("/chat/actions/:id/confirm", write, async (c) =>
    c.json(await confirmChatAction(opts.getDb(), c.get("principal").id, c.req.param("id"))),
  );

  app.post("/chat/actions/:id/reject", write, async (c) =>
    c.json(await rejectChatAction(opts.getDb(), c.get("principal").id, c.req.param("id"))),
  );

  // ---- agent profiles & routing rules (PM-38) ----
  app.get("/profiles", read, async (c) => c.json({ profiles: await listAgentProfiles(opts.getDb()) }));

  app.post("/profiles", admin, async (c) => {
    const input = parse(CreateAgentProfileInput, await jsonBody(c));
    return c.json(await createAgentProfile(opts.getDb(), c.get("principal").id, input), 201);
  });

  app.patch("/profiles/:name", admin, async (c) => {
    const input = parse(UpdateAgentProfileInput, await jsonBody(c));
    return c.json(await updateAgentProfile(opts.getDb(), c.get("principal").id, c.req.param("name"), input));
  });

  app.delete("/profiles/:name", admin, async (c) =>
    c.json(await deleteAgentProfile(opts.getDb(), c.get("principal").id, c.req.param("name"))),
  );

  app.get("/profile-rules", read, async (c) => c.json({ rules: await listProfileRules(opts.getDb()) }));

  app.post("/profile-rules", admin, async (c) => {
    const input = parse(CreateProfileRuleInput, await jsonBody(c));
    return c.json(await createProfileRule(opts.getDb(), c.get("principal").id, input), 201);
  });

  app.patch("/profile-rules/:id", admin, async (c) => {
    const input = parse(UpdateProfileRuleInput, await jsonBody(c));
    return c.json(await updateProfileRule(opts.getDb(), c.get("principal").id, c.req.param("id"), input));
  });

  app.delete("/profile-rules/:id", admin, async (c) =>
    c.json(await deleteProfileRule(opts.getDb(), c.get("principal").id, c.req.param("id"))),
  );

  // ---- API tokens (PM-7): listing needs admin; create/revoke also require the owner (service) ----
  app.get("/tokens", admin, async (c) => c.json({ tokens: await listTokens(opts.getDb()) }));

  app.post("/tokens", admin, async (c) => {
    const input = parse(CreateTokenInput, await jsonBody(c));
    const created = await createToken(opts.getDb(), c.get("principal").id, input);
    c.header("Cache-Control", "no-store");
    return c.json(created, 201);
  });

  app.delete("/tokens/:id", admin, async (c) =>
    c.json({ token: await revokeToken(opts.getDb(), c.get("principal").id, c.req.param("id")) }),
  );

  // ---- owner alerts (PM-55) ----
  app.post("/alerts/check", alertsScope, async (c) => {
    const notify = (opts.getNotifier ?? notifierFromEnv)();
    const baseUrl = process.env.PM_PUBLIC_URL ?? new URL(c.req.url).origin;
    const result = await checkAlerts(opts.getDb(), { notify, baseUrl });
    // Daily digest (PM-63) rides on the same schedule; at most once per local day.
    const digest = await maybeSendDigest(opts.getDb(), { notify, baseUrl });
    return c.json({ ...result, digest });
  });

  app.get("/metrics", read, async (c) => {
    const days = Number(c.req.query("days") ?? 7);
    return c.json(await computeMetrics(opts.getDb(), { days: Number.isFinite(days) ? days : 7 }));
  });

  app.get("/inbox", read, async (c) => c.json(await computeInbox(opts.getDb())));

  app.get("/digest", read, async (c) => c.json(await computeDigest(opts.getDb())));

  app.get("/alerts", read, async (c) => {
    const limit = Number(c.req.query("limit") ?? 100);
    return c.json({
      alerts: await listAlerts(opts.getDb(), { limit: Number.isFinite(limit) ? limit : 100 }),
    });
  });

  // ---- runners & runs ----
  app.get("/runners", read, async (c) => c.json({ runners: await listRunners(opts.getDb()) }));

  app.post("/runners/heartbeat", write, async (c) => {
    const input = parse(RunnerHeartbeatInput, await jsonBody(c));
    return c.json(await runnerHeartbeat(opts.getDb(), c.get("principal").id, input));
  });

  // Owner-only remote control (PM-57): the service itself re-checks `user:` (agent tokens get 403).
  app.post("/runners/:name/commands", write, async (c) => {
    const input = parse(IssueRunnerCommandInput, await jsonBody(c));
    return c.json(
      await issueRunnerCommand(opts.getDb(), c.get("principal").id, c.req.param("name"), input.command),
    );
  });

  app.get("/runners/:name/events", read, async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 50);
    return c.json({ events: await listRunnerEvents(opts.getDb(), c.req.param("name"), limit) });
  });

  app.get("/settings/pause", read, async (c) => c.json(await getPauseState(opts.getDb())));

  app.put("/settings/pause", admin, async (c) => {
    const input = parse(SetPauseInput, await jsonBody(c));
    return c.json(await setPauseState(opts.getDb(), c.get("principal").id, input));
  });

  app.post("/runs/claim", write, async (c) => {
    const input = parse(ClaimRunInput, await jsonBody(c));
    return c.json(await claimRun(opts.getDb(), c.get("principal").id, input));
  });

  app.get("/runs", read, async (c) => {
    const status = c.req.query("status");
    const parsedStatus = status ? parse(RunStatus.array(), status.split(",")) : undefined;
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    return c.json({
      runs: await listRuns(opts.getDb(), { issueRef: c.req.query("issue"), status: parsedStatus, limit }),
    });
  });

  app.get("/runs/:id", read, async (c) => c.json(await getRun(opts.getDb(), c.req.param("id"))));

  app.get("/runs/:id/events", read, async (c) => {
    const after = Number(c.req.query("after") ?? 0) || 0;
    return c.json({ events: await listRunEvents(opts.getDb(), c.req.param("id"), after) });
  });

  // Live timeline. SSE; the stream closes after a bounded window (Vercel Hobby duration limits)
  // and EventSource reconnects, resuming from Last-Event-ID (falling back to ?after=).
  app.get("/runs/:id/events/stream", read, async (c) => {
    const db = opts.getDb();
    const runId = c.req.param("id");
    await getRun(db, runId); // 404 as JSON before committing to a stream
    const resume = c.req.header("last-event-id") ?? c.req.query("after");
    const after = Number(resume ?? 0) || 0;
    return c.newResponse(streamRunEvents(db, runId, after, opts.sse, c.req.raw.signal), 200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
  });

  app.post("/runs/:id/heartbeat", write, async (c) => {
    const input = parse(RunHeartbeatInput, await jsonBody(c));
    return c.json(await heartbeatRun(opts.getDb(), c.get("principal").id, c.req.param("id"), input));
  });

  app.post("/runs/:id/events", write, async (c) => {
    const input = parse(AppendRunEventsInput, await jsonBody(c));
    return c.json(await appendRunEvents(opts.getDb(), c.get("principal").id, c.req.param("id"), input), 201);
  });

  app.post("/runs/:id/finish", write, async (c) => {
    const input = parse(FinishRunInput, await jsonBody(c));
    return c.json(await finishRun(opts.getDb(), c.get("principal").id, c.req.param("id"), input));
  });

  // Additive usage merge (PM-66): used by the PR keeper's conflict-resolution step, which runs
  // after the run that opened the PR has already finished.
  app.post("/runs/:id/usage", write, async (c) => {
    const input = parse(AddRunUsageInput, await jsonBody(c));
    return c.json(await addRunUsage(opts.getDb(), c.get("principal").id, c.req.param("id"), input));
  });

  // ---- cloud runners on AWS (PM-61) ----
  // The service re-checks `user:` on every start/stop/terminate (agent tokens get 403); the
  // backstop is a system job (alerts scope, like /alerts/check). All actions go through the
  // injected EC2 client, so without AWS env configured there is simply no client and no spend.
  const awsConfig = () => opts.getAwsInfraConfig?.() ?? null;
  const ec2 = () => opts.getEc2Client?.() ?? null;
  const requireAws = (): { config: AwsInfraConfig; client: Ec2Client } => {
    const config = awsConfig();
    const client = ec2();
    if (!config || !client) throw new ApiError(409, "aws_not_configured", "AWS is not set up");
    return { config, client };
  };

  app.get("/infra", read, async (c) => {
    const config = awsConfig();
    if (!config) return c.json({ configured: false });
    return c.json({ configured: true, ...(await listInstances(opts.getDb(), config)) });
  });

  app.post("/infra/instances", write, async (c) => {
    const { config, client } = requireAws();
    const input = parse(StartInstanceInput, await jsonBody(c));
    return c.json(await startInstance(opts.getDb(), c.get("principal").id, client, config, input), 201);
  });

  app.post("/infra/instances/:id/stop", write, async (c) => {
    const { client } = requireAws();
    return c.json(await stopInstance(opts.getDb(), c.get("principal").id, client, c.req.param("id")));
  });

  app.post("/infra/instances/:id/terminate", write, async (c) => {
    const { client } = requireAws();
    return c.json(await terminateInstance(opts.getDb(), c.get("principal").id, client, c.req.param("id")));
  });

  // Daily backstop (Vercel cron): stop any instance past its auto-stop timer. No-op when AWS is
  // not configured. `alerts` scope, same as the scheduled /alerts/check.
  app.post("/infra/backstop", alertsScope, async (c) => {
    const config = awsConfig();
    const client = ec2();
    if (!config || !client) return c.json({ stopped: [] });
    return c.json({ stopped: await stopExpiredInstances(opts.getDb(), client) });
  });

  // ---- MCP (Streamable HTTP, stateless). Scopes are enforced per tool. ----
  app.all("/mcp", async (c) => handleMcpRequest(c.req.raw, opts.getDb(), c.get("principal")));

  return app;
}

export type Api = ReturnType<typeof createApi>;
