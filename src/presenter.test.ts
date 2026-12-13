import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	exitCodeForRun,
	formatToolArgs,
	HumanPresenter,
	JsonPresenter,
	type Output,
	type RunSummary,
} from "./presenter.js";

class MemoryOutput implements Output {
	value = "";
	write(chunk: string): void {
		this.value += chunk;
	}
}

const summary: RunSummary = {
	text: "Hello",
	stopReason: "stop",
	sessionId: "session-1",
};

function event(value: Record<string, unknown>): AgentSessionEvent {
	return value as unknown as AgentSessionEvent;
}

test("human output streams text once and reports tools on stderr", () => {
	const stdout = new MemoryOutput();
	const stderr = new MemoryOutput();
	const presenter = new HumanPresenter(stdout, stderr);
	presenter.beginPrompt();
	presenter.handle(event({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Hel" },
	}));
	presenter.handle(event({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "lo" },
	}));
	presenter.handle(event({ type: "message_end", message: { role: "assistant" } }));
	presenter.handle(event({ type: "tool_execution_start", toolName: "read", args: { path: "README.md" } }));
	presenter.handle(event({ type: "tool_execution_end", toolName: "read", isError: false, durationMs: 12.4 }));
	presenter.finish(summary);
	assert.equal(stdout.value, "Hello\n");
	assert.match(stderr.value, /\[tool\] read \{"path":"README\.md"\}/);
	assert.match(stderr.value, /\[tool\] read done \(12 ms\)/);
});

test("human output uses authoritative text when no deltas were received", () => {
	const stdout = new MemoryOutput();
	const presenter = new HumanPresenter(stdout, new MemoryOutput());
	presenter.beginPrompt();
	presenter.finish(summary);
	assert.equal(stdout.value, "Hello\n");
});

test("JSON output is newline-delimited and contains the final result", () => {
	const stdout = new MemoryOutput();
	const presenter = new JsonPresenter(stdout);
	presenter.beginPrompt();
	presenter.handle(event({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Hello" },
	}));
	presenter.handle(event({ type: "tool_execution_start", toolCallId: "call-1", toolName: "ls", args: {} }));
	presenter.handle(event({ type: "tool_execution_end", toolCallId: "call-1", toolName: "ls", isError: false }));
	presenter.finish(summary);
	const records = stdout.value.trim().split("\n").map((line) => JSON.parse(line) as { type: string });
	assert.deepEqual(records.map((record) => record.type), ["text", "tool_start", "tool_end", "result"]);
	assert.deepEqual(records.at(-1), { type: "result", ...summary });
});

test("human output reports usage on stderr and can be silenced", () => {
	const usage = { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, total: 126, cost: 0.5 };
	const context = { tokens: 74_000, contextWindow: 200_000, percent: 37 };
	const withUsage = new MemoryOutput();
	new HumanPresenter(new MemoryOutput(), withUsage).finish({ ...summary, usage, sessionUsage: usage, context });
	assert.match(withUsage.value, /\[usage\] 100 in \/ 20 out · cache 5r \/ 1w · \$0\.5000 · ctx 37\.0%/);

	const silent = new MemoryOutput();
	new HumanPresenter(new MemoryOutput(), silent, { showUsage: false }).finish({ ...summary, usage });
	assert.equal(silent.value, "");

	const withoutUsage = new MemoryOutput();
	new HumanPresenter(new MemoryOutput(), withoutUsage).finish(summary);
	assert.equal(withoutUsage.value, "");
});

test("JSON result carries usage fields without dropping existing ones", () => {
	const stdout = new MemoryOutput();
	const presenter = new JsonPresenter(stdout);
	const usage = { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, total: 126, cost: 0.5 };
	presenter.beginPrompt();
	presenter.finish({ ...summary, usage, sessionUsage: usage });
	const record = JSON.parse(stdout.value.trim()) as Record<string, unknown>;
	assert.equal(record.type, "result");
	assert.equal(record.text, "Hello");
	assert.equal(record.stopReason, "stop");
	assert.equal(record.sessionId, "session-1");
	assert.deepEqual(record.usage, usage);
	assert.deepEqual(record.sessionUsage, usage);
	assert.equal("context" in record, false);
});

test("tool argument summaries are bounded", () => {
	const rendered = formatToolArgs({ value: "x".repeat(500) });
	assert.equal(rendered.length, 160);
	assert.ok(rendered.endsWith("…"));
});

test("run failures and aborts map to useful exit codes", () => {
	assert.equal(exitCodeForRun(summary), 0);
	assert.equal(exitCodeForRun({ ...summary, stopReason: "length" }), 1);
	assert.equal(exitCodeForRun({ ...summary, stopReason: "error" }), 1);
	assert.equal(exitCodeForRun({ ...summary, stopReason: "max_steps" }), 1);
	assert.equal(exitCodeForRun({ ...summary, stopReason: "aborted" }), 130);
});
