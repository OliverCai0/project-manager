/**
 * SSE stream of run events for the live timeline.
 *
 * Hobby-safe by design (ADR-0001): Vercel Hobby caps function duration, so the stream always
 * closes itself after `windowMs`. Browsers' EventSource reconnects automatically and resumes
 * from the last delivered event via the `Last-Event-ID` header — every `run_event` message
 * carries the run_events row id as its SSE id. A terminal `done` event tells clients the run
 * is finished so they can stop reconnecting.
 */
import type { Db } from "@pm/db";
import { ACTIVE_RUN_STATUSES } from "@pm/shared";
import { getChatThread, listChatMessages } from "./services/chat";
import { getRun, listRunEvents } from "./services/runs";

export interface SseOptions {
  /** How often to poll the DB for new events. */
  pollMs?: number;
  /** Close the stream after this long; clients reconnect. Keep under the platform's limit. */
  windowMs?: number;
}

const DEFAULTS: Required<SseOptions> = { pollMs: 2000, windowMs: 25_000 };

const encoder = new TextEncoder();

const isActive = (status: string) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

function message(fields: { id?: number; event?: string; data?: unknown }): Uint8Array {
  let out = "";
  if (fields.id !== undefined) out += `id: ${fields.id}\n`;
  if (fields.event) out += `event: ${fields.event}\n`;
  out += `data: ${JSON.stringify(fields.data ?? null)}\n\n`;
  return encoder.encode(out);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

export function streamRunEvents(
  db: Db,
  runId: string,
  afterId: number,
  options: SseOptions = {},
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const { pollMs, windowMs } = { ...DEFAULTS, ...options };
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
          return true;
        } catch {
          cancelled = true; // client went away mid-enqueue
          return false;
        }
      };

      const deadline = Date.now() + windowMs;
      let cursor = afterId;
      let lastStatus: string | undefined;

      try {
        send(encoder.encode("retry: 2000\n\n"));
        while (!cancelled && !signal?.aborted) {
          // Read the run before its events: anything appended in between is picked up here,
          // so a finished run never closes the stream with undelivered events.
          const run = await getRun(db, runId);
          const events = await listRunEvents(db, runId, cursor);
          for (const e of events) {
            cursor = e.id;
            if (!send(message({ id: e.id, event: "run_event", data: e }))) break;
          }
          if (!isActive(run.status)) {
            send(message({ event: "done", data: run }));
            break;
          }
          if (run.status !== lastStatus) {
            lastStatus = run.status;
            send(message({ event: "run", data: run }));
          } else if (!events.length) {
            send(encoder.encode(": ping\n\n")); // keepalive through proxies
          }
          if (Date.now() + pollMs > deadline) break; // Hobby-safe window: client reconnects
          await sleep(pollMs, signal);
        }
      } catch {
        // DB hiccup or client gone: just end the stream, the client reconnects.
      } finally {
        try {
          controller.close();
        } catch {
          // already closed/errored
        }
      }
    },
    cancel() {
      cancelled = true;
    },
  });
}

/**
 * SSE stream of one chat thread's messages (PM-42). Same Hobby-safe windowed-poll/reconnect
 * design as `streamRunEvents`, but a thread never "finishes" — there is no terminal event; the
 * client just keeps reconnecting with Last-Event-ID for as long as its panel is open.
 */
export function streamChatMessages(
  db: Db,
  threadId: string,
  afterId: number,
  options: SseOptions = {},
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const { pollMs, windowMs } = { ...DEFAULTS, ...options };
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
          return true;
        } catch {
          cancelled = true;
          return false;
        }
      };

      const deadline = Date.now() + windowMs;
      let cursor = afterId;
      let lastStatus: string | undefined;

      try {
        send(encoder.encode("retry: 2000\n\n"));
        while (!cancelled && !signal?.aborted) {
          const thread = await getChatThread(db, threadId);
          const messages = await listChatMessages(db, threadId, cursor);
          for (const m of messages) {
            cursor = m.id;
            if (!send(message({ id: m.id, event: "chat_message", data: m }))) break;
          }
          if (thread.status !== lastStatus) {
            lastStatus = thread.status;
            send(message({ event: "thread", data: thread }));
          } else if (!messages.length) {
            send(encoder.encode(": ping\n\n")); // keepalive through proxies
          }
          if (Date.now() + pollMs > deadline) break; // Hobby-safe window: client reconnects
          await sleep(pollMs, signal);
        }
      } catch {
        // DB hiccup or client gone: just end the stream, the client reconnects.
      } finally {
        try {
          controller.close();
        } catch {
          // already closed/errored
        }
      }
    },
    cancel() {
      cancelled = true;
    },
  });
}
