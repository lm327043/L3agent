import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextUsage, SessionStats } from "@earendil-works/pi-coding-agent";
import {
	diffUsage,
	formatCompaction,
	formatContextUsage,
	formatCost,
	formatTokens,
	formatUsage,
	formatUsageLine,
	formatUsageReport,
	snapshotUsage,
	usageTotals,
	type UsageSource,
	type UsageTotals,
} from "./usage.js";

function stats(overrides: Partial<SessionStats> = {}): SessionStats {
	return {
		sessionFile: "/sessions/session-1.jsonl",
		sessionId: "session-1",
		userMessages: 2,
		assistantMessages: 3,
		toolCalls: 4,
		toolResults: 4,
		totalMessages: 9,
		tokens: { input: 12_340, output: 1_205, cacheRead: 8_000, cacheWrite: 0, total: 21_545 },
		cost: 0.0412,
		...overrides,
	};
}

function source(value: SessionStats): UsageSource {
	return { getSessionStats: () => value };
}

const totals: UsageTotals = { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, total: 126, cost: 0.5 };

test("snapshot reads tokens, cost, and message counts from session stats", () => {
	const snapshot = snapshotUsage(source(stats()));
	assert.deepEqual(usageTotals(snapshot), {
		input: 12_340,
		output: 1_205,
		cacheRead: 8_000,
		cacheWrite: 0,
		total: 21_545,
		cost: 0.0412,
	});
	assert.deepEqual(snapshot.counts, {
		userMessages: 2,
		assistantMessages: 3,
		toolCalls: 4,
		toolResults: 4,
		totalMessages: 9,
	});
});

test("diff reports what a single prompt spent", () => {
	const before = snapshotUsage(source(stats()));
	const after = snapshotUsage(
		source(
			stats({
				tokens: { input: 12_440, output: 1_305, cacheRead: 8_000, cacheWrite: 10, total: 21_755 },
				cost: 0.0512,
			}),
		),
	);
	const delta = diffUsage(before, after);
	assert.deepEqual({ ...delta, cost: 0 }, {
		input: 100,
		output: 100,
		cacheRead: 0,
		cacheWrite: 10,
		total: 210,
		cost: 0,
	});
	assert.ok(Math.abs(delta.cost - 0.01) < 1e-9, `cost delta ${delta.cost}`);
});

test("diff never reports negative or non-finite deltas", () => {
	const before = snapshotUsage(source(stats()));
	const after = snapshotUsage(source(stats({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 })));
	assert.deepEqual(diffUsage(before, after), {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
		cost: 0,
	});
});

test("token and cost formatting is stable", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(1_234_567), "1,234,567");
	assert.equal(formatTokens(Number.NaN), "0");
	assert.equal(formatCost(0), "$0.0000");
	assert.equal(formatCost(-1), "$0.0000");
	assert.equal(formatCost(0.04126), "$0.0413");
	assert.equal(formatUsage(totals), "100 in / 20 out · cache 5r / 1w · $0.5000");
});

test("context usage is omitted when unknown", () => {
	assert.equal(formatContextUsage(undefined), undefined);
	assert.equal(formatContextUsage({ tokens: null, contextWindow: 200_000, percent: null }), "ctx unknown of 200,000");
	assert.equal(
		formatContextUsage({ tokens: 74_000, contextWindow: 200_000, percent: 37 }),
		"ctx 37.0% (74,000/200,000)",
	);
});

test("usage line appends context when it is known", () => {
	assert.equal(formatUsageLine(totals), "[usage] 100 in / 20 out · cache 5r / 1w · $0.5000");
	const context: ContextUsage = { tokens: 74_000, contextWindow: 200_000, percent: 37 };
	assert.equal(
		formatUsageLine(totals, context),
		"[usage] 100 in / 20 out · cache 5r / 1w · $0.5000 · ctx 37.0% (74,000/200,000)",
	);
});

test("compaction line reports the size change and the context left", () => {
	assert.equal(formatCompaction(48_000, 9_500), "Compacted 48,000 → 9,500 tokens");
	// Pi only reports the estimate when the summarizer provided one.
	assert.equal(formatCompaction(48_000, undefined), "Compacted 48,000 tokens");
	assert.equal(
		formatCompaction(48_000, 9_500, { tokens: 9_500, contextWindow: 200_000, percent: 4.75 }),
		"Compacted 48,000 → 9,500 tokens · ctx 4.8% (9,500/200,000)",
	);
});

test("report lists totals, cost, counts, and context", () => {
	const report = formatUsageReport(snapshotUsage(source(stats())), {
		tokens: 74_000,
		contextWindow: 200_000,
		percent: 37,
	});
	assert.match(report, /Tokens: 12,340 in \/ 1,205 out · cache 8,000r \/ 0w · \$0\.0412 · 21,545 total/);
	assert.match(report, /Cost: \$0\.0412/);
	assert.match(report, /Messages: 9 total \(2 user, 3 assistant\) · tool calls 4, results 4/);
	assert.match(report, /Context: 37\.0% \(74,000\/200,000\)/);
});
