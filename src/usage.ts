import type { AgentSession, ContextUsage, SessionStats } from "@earendil-works/pi-coding-agent";

/** Token and cost totals, in the shape Pi reports them through SessionStats. */
export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
}

export interface SessionCounts {
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
}

export interface UsageSnapshot extends UsageTotals {
	counts: SessionCounts;
}

/** The session surface usage reporting needs, so tests can pass a small fake. */
export type UsageSource = Pick<AgentSession, "getSessionStats">;

function totalsFrom(stats: SessionStats): UsageTotals {
	return {
		input: stats.tokens.input,
		output: stats.tokens.output,
		cacheRead: stats.tokens.cacheRead,
		cacheWrite: stats.tokens.cacheWrite,
		total: stats.tokens.total,
		cost: stats.cost,
	};
}

/**
 * Read cumulative usage for the whole session. Pi aggregates every persisted entry, including
 * history that was compacted away, so these totals reflect what was actually billed.
 */
export function snapshotUsage(session: UsageSource): UsageSnapshot {
	const stats = session.getSessionStats();
	return {
		...totalsFrom(stats),
		counts: {
			userMessages: stats.userMessages,
			assistantMessages: stats.assistantMessages,
			toolCalls: stats.toolCalls,
			toolResults: stats.toolResults,
			totalMessages: stats.totalMessages,
		},
	};
}

/** Drop the message counters, keeping only tokens and cost. */
export function usageTotals(snapshot: UsageSnapshot): UsageTotals {
	return {
		input: snapshot.input,
		output: snapshot.output,
		cacheRead: snapshot.cacheRead,
		cacheWrite: snapshot.cacheWrite,
		total: snapshot.total,
		cost: snapshot.cost,
	};
}

function nonNegative(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Usage spent between two snapshots of the same session. Never reports negative deltas. */
export function diffUsage(before: UsageTotals, after: UsageTotals): UsageTotals {
	return {
		input: nonNegative(after.input - before.input),
		output: nonNegative(after.output - before.output),
		cacheRead: nonNegative(after.cacheRead - before.cacheRead),
		cacheWrite: nonNegative(after.cacheWrite - before.cacheWrite),
		total: nonNegative(after.total - before.total),
		cost: nonNegative(after.cost - before.cost),
	};
}

export function formatTokens(value: number): string {
	if (!Number.isFinite(value)) return "0";
	return Math.round(value).toLocaleString("en-US");
}

export function formatCost(cost: number): string {
	const value = Number.isFinite(cost) && cost > 0 ? cost : 0;
	return `$${value.toFixed(4)}`;
}

/** One-line usage summary, for example: 12,340 in / 1,205 out · cache 8,000r / 0w · $0.0412 */
export function formatUsage(usage: UsageTotals): string {
	return (
		`${formatTokens(usage.input)} in / ${formatTokens(usage.output)} out` +
		` · cache ${formatTokens(usage.cacheRead)}r / ${formatTokens(usage.cacheWrite)}w` +
		` · ${formatCost(usage.cost)}`
	);
}

/** Context window usage, or undefined when Pi cannot estimate it yet. */
export function formatContextUsage(usage: ContextUsage | undefined): string | undefined {
	if (!usage) return undefined;
	if (usage.tokens === null || usage.percent === null) {
		return `ctx unknown of ${formatTokens(usage.contextWindow)}`;
	}
	return `ctx ${usage.percent.toFixed(1)}% (${formatTokens(usage.tokens)}/${formatTokens(usage.contextWindow)})`;
}

/** Compact single line used after every prompt in human output. */
export function formatUsageLine(usage: UsageTotals, context?: ContextUsage): string {
	const contextText = formatContextUsage(context);
	return `[usage] ${formatUsage(usage)}${contextText ? ` · ${contextText}` : ""}`;
}

/**
 * One line for the interactive /compact command. The estimate is optional because Pi only knows
 * the post-compaction size when the summarizer reported it.
 */
export function formatCompaction(tokensBefore: number, tokensAfter: number | undefined, context?: ContextUsage): string {
	const saved =
		tokensAfter === undefined
			? `${formatTokens(tokensBefore)} tokens`
			: `${formatTokens(tokensBefore)} → ${formatTokens(tokensAfter)} tokens`;
	const contextText = formatContextUsage(context);
	return `Compacted ${saved}${contextText ? ` · ${contextText}` : ""}`;
}

/** Multi-line report for the interactive /cost command. */
export function formatUsageReport(snapshot: UsageSnapshot, context?: ContextUsage): string {
	const { counts } = snapshot;
	const lines = [
		`Tokens: ${formatUsage(snapshot)} · ${formatTokens(snapshot.total)} total`,
		`Cost: ${formatCost(snapshot.cost)}`,
		`Messages: ${counts.totalMessages} total (${counts.userMessages} user, ${counts.assistantMessages} assistant)` +
			` · tool calls ${counts.toolCalls}, results ${counts.toolResults}`,
	];
	const contextText = formatContextUsage(context);
	if (contextText) lines.push(`Context: ${contextText.replace(/^ctx /, "")}`);
	return lines.join("\n");
}
