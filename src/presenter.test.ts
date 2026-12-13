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
