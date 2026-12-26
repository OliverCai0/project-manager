import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RunDto, RunEventDto } from "@/lib/run-stream";
import { RunTimeline } from "./run-timeline";

const run = (over: Partial<RunDto> = {}): RunDto => ({
  id: "11111111-2222-4333-8444-555555555555",
  status: "running",
  agent: "agent:worker",
  attempt: 1,
  branch: "agent/x",
  prUrl: null,
  summary: null,
  error: null,
  runnerName: "mac",
  profile: "default",
  model: "sonnet",
  usage: null,
  issueRef: "PM-17",
  issueTitle: "Live run timeline",
  createdAt: "2026-12-14T00:00:00.000Z",
  startedAt: "2026-12-14T00:00:01.000Z",
  finishedAt: null,
  ...over,
});

const ev = (id: number, message: string): RunEventDto => ({
  id,
  runId: run().id,
  type: "log",
  message,
  data: null,
  createdAt: "2026-12-14T00:00:02.000Z",
});

describe("RunTimeline", () => {
  it("renders the backlog of events in order with the run status", () => {
    const html = renderToStaticMarkup(
      <RunTimeline initialRun={run()} initialEvents={[ev(1, "cloning repo"), ev(2, "running agent")]} />,
    );
    expect(html.indexOf("cloning repo")).toBeGreaterThan(-1);
    expect(html.indexOf("cloning repo")).toBeLessThan(html.indexOf("running agent"));
    expect(html).toContain("running"); // status chip
    expect(html).toContain("connecting…"); // active run: the client will open the SSE stream
    expect(html).toContain("sonnet"); // model used
  });

  it("shows no connection indicator or empty-state noise for a finished run", () => {
    const html = renderToStaticMarkup(
      <RunTimeline
        initialRun={run({ status: "failed", error: "boom", finishedAt: "2026-12-14T00:01:00.000Z" })}
        initialEvents={[]}
      />,
    );
    expect(html).toContain("failed");
    expect(html).toContain("boom");
    expect(html).toContain("No events yet.");
    expect(html).not.toContain("connecting…");
  });
});
