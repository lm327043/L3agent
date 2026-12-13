import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession, AgentSessionEvent, SessionStats } from "@earendil-works/pi-coding-agent";
import type { Presenter, RunSummary } from "./presenter.js";
import { PromptRunner, StepBudget } from "./runner.js";

const turnStart = { type: "turn_start" } as AgentSessionEvent;
const otherEvent = { type: "agent_start" } as AgentSessionEvent;

test("step budget permits the configured number of model turns", () => {
	const budget = new StepBudget(2);
	assert.equal(budget.observe(turnStart), false);
	assert.equal(budget.observe(otherEvent), false);
	assert.equal(budget.observe(turnStart), false);
	assert.equal(budget.wasExceeded, false);
	assert.equal(budget.observe(turnStart), true);
	assert.equal(budget.wasExceeded, true);
	assert.equal(budget.observe(turnStart), false, "does not request repeated aborts");
});

test("step budget resets independently for each prompt", () => {
	const budget = new StepBudget(1);
	budget.observe(turnStart);
	budget.observe(turnStart);
	assert.equal(budget.wasExceeded, true);
	budget.reset();
	assert.equal(budget.wasExceeded, false);
	assert.equal(budget.observe(turnStart), false);
});

function sessionStats(tokens: number, cost: number): SessionStats {
	return {
		sessionFile: "/sessions/session-1.jsonl",
		sessionId: "session-1",
		userMessages: 1,
		assistantMessages: 1,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 2,
		tokens: { input: tokens, output: tokens, cacheRead: 0, cacheWrite: 0, total: tokens * 2 },
		cost,
	};
}

class FakeSession {
	readonly sessionId = "session-1";
	readonly messages: unknown[] = [];
	stats = sessionStats(100, 0.25);
	aborted = false;
	turns = 0;
	private listeners: Array<(event: AgentSessionEvent) => void> = [];

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((candidate) => candidate !== listener);
		};
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of [...this.listeners]) listener(event);
	}

	async prompt(): Promise<void> {
		for (let index = 0; index < this.turns; index += 1) this.emit({ type: "turn_start" } as AgentSessionEvent);
		this.stats = sessionStats(150, 0.5);
	}

	async abort(): Promise<void> {
		this.aborted = true;
	}

	getLastAssistantText(): string {
		return "done";
	}

	getSessionStats(): SessionStats {
		return this.stats;
	}

	getContextUsage() {
		return { tokens: 1_000, contextWindow: 200_000, percent: 0.5 };
	}

	get isStreaming(): boolean {
		return false;
	}
}

class RecordingPresenter implements Presenter {
	summaries: RunSummary[] = [];

	beginPrompt(): void {}

	handle(): void {}

	finish(summary: RunSummary): void {
		this.summaries.push(summary);
	}
}

function asSession(fake: FakeSession): AgentSession {
	return fake as unknown as AgentSession;
}

test("a run reports per-prompt and cumulative usage", async () => {
	const session = new FakeSession();
	const presenter = new RecordingPresenter();
	const runner = new PromptRunner(asSession(session), presenter, 5);

	const summary = await runner.run("hello");

	assert.equal(presenter.summaries.length, 1);
	assert.deepEqual(summary.usage, {
		input: 50,
		output: 50,
		cacheRead: 0,
		cacheWrite: 0,
		total: 100,
		cost: 0.25,
	});
	assert.deepEqual(summary.sessionUsage, {
		input: 150,
		output: 150,
		cacheRead: 0,
		cacheWrite: 0,
		total: 300,
		cost: 0.5,
	});
	assert.deepEqual(summary.context, { tokens: 1_000, contextWindow: 200_000, percent: 0.5 });
});

test("usage survives a run stopped by the step budget", async () => {
	const session = new FakeSession();
	session.turns = 2;
	const presenter = new RecordingPresenter();
	const runner = new PromptRunner(asSession(session), presenter, 1);

	const summary = await runner.run("hello");

	assert.equal(session.aborted, true);
	assert.equal(summary.stopReason, "max_steps");
	assert.equal(summary.usage?.total, 100);
	assert.equal(summary.sessionUsage?.total, 300);
});
