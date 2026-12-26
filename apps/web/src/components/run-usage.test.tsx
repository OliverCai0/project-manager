import type { RunUsage } from "@pm/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunUsageSummary } from "./run-usage";

describe("RunUsageSummary", () => {
  it("shows tokens per model and the total notional cost", () => {
    const usage: RunUsage = {
      "claude-sonnet-5": { inputTokens: 1200, outputTokens: 300, costUsd: 0.0234 },
      "claude-haiku-4-5": { inputTokens: 50, outputTokens: 10, costUsd: 0.001 },
    };
    const html = renderToStaticMarkup(<RunUsageSummary usage={usage} />);
    expect(html).toContain("claude-sonnet-5");
    expect(html).toContain("claude-haiku-4-5");
    expect(html).toContain("1.5k tokens"); // 1200 + 300
    expect(html).toContain("60 tokens"); // 50 + 10
    expect(html).toContain("notional cost");
    expect(html).toContain("$0.0244"); // 0.0234 + 0.001, labeled notional (PM-66: subscription, not a charge)
  });

  it("renders a placeholder when there is no usage yet", () => {
    expect(renderToStaticMarkup(<RunUsageSummary usage={null} />)).toContain("—");
    expect(renderToStaticMarkup(<RunUsageSummary usage={{}} />)).toContain("—");
  });
});
