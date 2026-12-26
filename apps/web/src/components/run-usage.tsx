import type { RunUsage } from "@pm/shared";
import { formatNotionalCostUsd, formatTokenCount, totalNotionalCostUsd, totalTokens } from "@/lib/ui";

/** Tokens + notional cost per model (PM-66). The cost is informational, never a charge — runs
 *  use the Claude subscription, not a metered API key. */
export function RunUsageSummary({ usage }: { usage: RunUsage | null }) {
  // Skip non-object entries: rows recorded before PM-66 used a flat { inputTokens, … } shape.
  const models = usage ? Object.entries(usage).filter(([, u]) => !!u && typeof u === "object") : [];
  if (!models.length) return <span className="text-neutral-500">—</span>;

  return (
    <div data-testid="run-usage">
      <ul className="space-y-0.5">
        {models.map(([model, u]) => (
          <li key={model} className="flex items-baseline justify-between gap-2" data-testid="run-usage-model">
            <code className="truncate font-mono text-xs text-neutral-400">{model}</code>
            <span className="whitespace-nowrap text-neutral-200">
              {formatTokenCount(totalTokens(u))} tokens
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-1 text-xs text-neutral-500" data-testid="run-usage-cost">
        notional cost: {formatNotionalCostUsd(totalNotionalCostUsd(usage ?? {}))}
      </div>
    </div>
  );
}
