// Display formatting for thread costs. Pure; kept free of React so the exact
// strings are unit-testable.
import type { ThreadCost } from "./contract";

/** `$0.0432` provider-confirmed, `~$0.0432` calculated, `—` when absent. */
export function formatUsd(usd: number | null, estimated: boolean): string {
  if (usd === null || !Number.isFinite(usd)) return "—";
  const text = `$${usd.toFixed(4)}`;
  return estimated ? `~${text}` : text;
}

export function formatCalls(calls: number): string {
  return calls === 1 ? "1 call" : `${calls} calls`;
}

/** The composer banner line: `Last turn: $0.0124 · Session: $0.0432 · 28 calls`. */
export function formatBannerText(cost: ThreadCost): string {
  return [
    `Last turn: ${formatUsd(cost.lastTurnUsd, cost.lastTurnEstimated)}`,
    `Session: ${formatUsd(cost.sessionUsd, cost.sessionEstimated)}`,
    formatCalls(cost.calls),
  ].join(" · ");
}

/** Tooltip for the sidebar row badge. */
export function formatRowTitle(cost: ThreadCost): string {
  return formatBannerText(cost);
}
