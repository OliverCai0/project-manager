"use client";

import { useEffect, useState } from "react";
import {
  isRunActive,
  lastEventId,
  mergeEvents,
  type RunDto,
  type RunEventDto,
  runStreamPath,
} from "@/lib/run-stream";
import { formatTime, RUN_STATUS_STYLE } from "@/lib/ui";

type Connection = "connecting" | "live" | "reconnecting" | "closed";

const CONNECTION_LABEL: Record<Connection, string> = {
  connecting: "connecting…",
  live: "live",
  reconnecting: "reconnecting…",
  closed: "stream ended",
};

/**
 * Live timeline for a run. Streams events over SSE; the server closes the stream periodically
 * (Vercel Hobby duration limits) and EventSource reconnects on its own, resuming from the last
 * delivered event id via Last-Event-ID. A terminal `done` event stops the stream for good.
 */
export function RunTimeline({
  initialRun,
  initialEvents,
}: {
  initialRun: RunDto;
  initialEvents: RunEventDto[];
}) {
  const [run, setRun] = useState(initialRun);
  const [events, setEvents] = useState(initialEvents);
  const [connection, setConnection] = useState<Connection>(
    isRunActive(initialRun.status) ? "connecting" : "closed",
  );

  useEffect(() => {
    if (!isRunActive(initialRun.status)) return;
    const source = new EventSource(runStreamPath(initialRun.id, lastEventId(initialEvents)));
    source.addEventListener("run_event", (e) => {
      setEvents((prev) => mergeEvents(prev, [JSON.parse(e.data) as RunEventDto]));
    });
    source.addEventListener("run", (e) => setRun(JSON.parse(e.data) as RunDto));
    source.addEventListener("done", (e) => {
      setRun(JSON.parse(e.data) as RunDto);
      setConnection("closed");
      source.close();
    });
    source.onopen = () => setConnection("live");
    // Fires on every server-side window close; EventSource reconnects with Last-Event-ID.
    source.onerror = () => setConnection((c) => (c === "closed" ? c : "reconnecting"));
    return () => source.close();
  }, [initialRun.id, initialRun.status, initialEvents]);

  return (
    <div data-testid="run-timeline">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        <span
          className={`rounded px-2 py-0.5 text-xs ${RUN_STATUS_STYLE[run.status]}`}
          data-testid="run-status"
        >
          {run.status}
        </span>
        {run.model ? (
          <span className="font-mono text-xs text-neutral-400" data-testid="run-model">
            {run.model}
          </span>
        ) : null}
        {isRunActive(run.status) ? (
          <span className="text-xs text-neutral-500" data-testid="run-connection">
            <span
              className={`mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle ${
                connection === "live" ? "bg-emerald-400" : "bg-neutral-600"
              }`}
            />
            {CONNECTION_LABEL[connection]}
          </span>
        ) : null}
      </div>

      {run.error ? <p className="mb-3 text-sm text-red-300">{run.error}</p> : null}
      {run.summary ? (
        <p className="mb-3 whitespace-pre-wrap text-sm text-neutral-300">{run.summary}</p>
      ) : null}

      {events.length === 0 ? (
        <p className="text-sm text-neutral-500">No events yet.</p>
      ) : (
        <ol className="space-y-1.5 border-l border-neutral-800 pl-4 text-sm" data-testid="run-events">
          {events.map((e) => (
            <li key={e.id} className="text-neutral-300" data-testid="run-event">
              <span className="mr-2 rounded bg-neutral-800 px-1.5 py-0.5 font-mono text-xs text-neutral-400">
                {e.type}
              </span>
              <span className="whitespace-pre-wrap">{e.message}</span>{" "}
              <time className="text-xs text-neutral-600" dateTime={e.createdAt}>
                {formatTime(e.createdAt)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
