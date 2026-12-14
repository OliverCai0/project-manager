/**
 * Live run timeline SSE stream (PM-17).
 *
 * Acceptance: the run page streams events over SSE, survives reconnects (Last-Event-ID resume)
 * and is Hobby-safe (the stream always closes itself within a bounded window).
 */
import { apiTokens, type Db, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";

const POLL_MS = 25;
const WINDOW_MS = 400;

let db: Db;
let close: () => Promise<void>;
let api: Api;
const tok: Record<string, string> = {};
// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
type Res = { status: number; body: any };

async function call(method: string, path: string, body?: unknown, who = "runner"): Promise<Res> {
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${tok[who]}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

interface SseMessage {
  id?: number;
  event?: string;
  // biome-ignore lint/suspicious/noExplicitAny: JSON payloads in tests
  data?: any;
}

function parseSse(text: string): SseMessage[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() && !block.startsWith(":"))
    .map((block) => {
      const msg: SseMessage = {};
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) msg.id = Number(line.slice(4));
        if (line.startsWith("event: ")) msg.event = line.slice(7);
        if (line.startsWith("data: ")) msg.data = JSON.parse(line.slice(6));
      }
      return msg;
    })
    .filter((m) => m.event || m.id !== undefined || m.data !== undefined);
}

/** Open the stream and read it to the end (the server always closes it). */
async function readStream(runId: string, opts: { after?: number; lastEventId?: string; who?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${tok[opts.who ?? "owner"]}` };
  if (opts.lastEventId !== undefined) headers["last-event-id"] = opts.lastEventId;
  const qs = opts.after !== undefined ? `?after=${opts.after}` : "";
  const started = Date.now();
  const res = await api.request(`/api/v1/runs/${runId}/events/stream${qs}`, { headers });
  const text = await res.text();
  return { res, text, messages: parseSse(text), elapsed: Date.now() - started };
}

async function mkToken(name: string, principal: string, scopes: string[]) {
  const t = generateToken();
  await db.insert(apiTokens).values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes });
  tok[name] = t.token;
}

let seq = 0;
/** Fresh app + issue + claimed run, so each test owns an isolated event stream. */
async function newRun(): Promise<{ id: string }> {
  const key = `S${++seq}X`;
  expect((await call("POST", "/apps", { key, name: key }, "owner")).status).toBe(201);
  await call("POST", `/apps/${key}/issues`, { state: "todo", title: "streamed" }, "owner");
  const res = await call("POST", "/runs/claim", { runnerName: "mac", appKeys: [key], agent: "agent:w" });
  expect(res.body.run).toBeTruthy();
  return res.body.run;
}

const append = (runId: string, messages: string[]) =>
  call("POST", `/runs/${runId}/events`, { events: messages.map((m) => ({ type: "log", message: m })) });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db, sse: { pollMs: POLL_MS, windowMs: WINDOW_MS } });
  await mkToken("owner", "user:owner", ["admin"]);
  await mkToken("runner", "runner:mac", ["read", "write"]);
  expect((await call("POST", "/runners/heartbeat", { name: "mac", hostname: "mbp" })).status).toBe(200);
});

afterAll(async () => close());

describe("GET /runs/:id/events/stream", () => {
  it("is SSE: sends backlog and events appended while connected, then closes at the window", async () => {
    const run = await newRun();
    await append(run.id, ["a", "b"]);

    const pending = readStream(run.id);
    setTimeout(() => void append(run.id, ["c"]), WINDOW_MS / 4); // appended mid-stream
    const { res, text, messages, elapsed } = await pending;

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain("retry: 2000");

    const events = messages.filter((m) => m.event === "run_event");
    expect(events.map((m) => m.data.message)).toEqual(["a", "b", "c"]);
    // Every event carries its row id as the SSE id so EventSource can resume from it.
    for (const m of events) expect(m.id).toBe(m.data.id);
    // A status snapshot is sent for the UI; the run is still active so there is no terminal event...
    expect(messages.some((m) => m.event === "run" && m.data.status === "claimed")).toBe(true);
    expect(messages.some((m) => m.event === "done")).toBe(false);
    // ...and the server closed the stream on its own within the Hobby-safe window.
    expect(elapsed).toBeLessThan(WINDOW_MS * 4);
  });

  it("resumes from Last-Event-ID on reconnect, preferring it over ?after=", async () => {
    const run = await newRun();
    await append(run.id, ["a", "b", "c"]);
    const all = (await call("GET", `/runs/${run.id}/events`)).body.events;

    const resumed = await readStream(run.id, { lastEventId: String(all[1].id), after: 0 });
    const events = resumed.messages.filter((m) => m.event === "run_event");
    expect(events.map((m) => m.data.message)).toEqual(["c"]); // nothing redelivered

    const viaQuery = await readStream(run.id, { after: all[2].id });
    expect(viaQuery.messages.filter((m) => m.event === "run_event")).toEqual([]);
  });

  it("sends a terminal done event and closes early when the run finishes", async () => {
    const run = await newRun();
    await append(run.id, ["working"]);

    const pending = readStream(run.id);
    setTimeout(async () => {
      await append(run.id, ["final"]);
      await call("POST", `/runs/${run.id}/finish`, { status: "succeeded", summary: "ok" });
    }, WINDOW_MS / 4);
    const { messages } = await pending;

    const events = messages.filter((m) => m.event === "run_event");
    expect(events.map((m) => m.data.message)).toEqual(["working", "final"]); // nothing lost at shutdown
    const done = messages.find((m) => m.event === "done");
    expect(done?.data).toMatchObject({ status: "succeeded", summary: "ok" });
  });

  it("a stream opened on an already-finished run gets the backlog and done immediately", async () => {
    const run = await newRun();
    await append(run.id, ["x"]);
    await call("POST", `/runs/${run.id}/finish`, { status: "failed", error: "boom" });

    const { messages, elapsed } = await readStream(run.id);
    expect(messages.filter((m) => m.event === "run_event")).toHaveLength(1);
    expect(messages.find((m) => m.event === "done")?.data).toMatchObject({ status: "failed" });
    expect(elapsed).toBeLessThan(WINDOW_MS); // closed without waiting for the window
  });

  it("rejects unknown runs and unauthenticated requests before streaming", async () => {
    const missing = await api.request("/api/v1/runs/00000000-0000-0000-0000-000000000000/events/stream", {
      headers: { authorization: `Bearer ${tok.owner}` },
    });
    expect(missing.status).toBe(404);
    const body = (await missing.json()) as { error: { code: string } };
    expect(body.error.code).toBe("not_found");

    const run = await newRun();
    const anon = await api.request(`/api/v1/runs/${run.id}/events/stream`);
    expect(anon.status).toBe(401);
  });
});
