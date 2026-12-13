import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession, AgentSessionEvent, ModelRuntime, SessionStats } from "@earendil-works/pi-coding-agent";
import { AgentController, type OpenAgentFn } from "./controller.js";
import { type CliOptions, parseArgs } from "./options.js";
import type { Presenter, RunSummary } from "./presenter.js";
import type { PiAgent } from "./session.js";

interface FakeModel {
	provider: string;
	id: string;
}

class FakeSession {
	readonly sessionId: string;
	sessionFile: string | undefined = "/sessions/session.jsonl";
	model: FakeModel | undefined = { provider: "anthropic", id: "claude-sonnet-4-6" };
	thinkingLevel = "medium";
	availableLevels = ["off", "low", "medium", "high"];
	activeTools = ["read", "bash"];
	isStreaming = false;
	messages: unknown[] = [];
	closed = false;
	listeners: Array<(event: AgentSessionEvent) => void> = [];
	prompts: string[] = [];

	constructor(sessionId = "session-1") {
		this.sessionId = sessionId;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((candidate) => candidate !== listener);
		};
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of [...this.listeners]) listener(event);
	}

	async prompt(text: string): Promise<void> {
		this.prompts.push(text);
	}

	async abort(): Promise<void> {}

	async setModel(model: FakeModel): Promise<void> {
		this.model = model;
	}

	setThinkingLevel(level: string): void {
		this.thinkingLevel = level === "xhigh" ? "high" : level;
	}

	getAvailableThinkingLevels(): string[] {
		return this.availableLevels;
	}

	supportsThinking(): boolean {
		return true;
	}

	getActiveToolNames(): string[] {
		return this.activeTools;
	}

	getLastAssistantText(): string {
		return "answer";
	}

	getSessionStats(): SessionStats {
		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
			cost: 0.01,
		};
	}

	getContextUsage() {
		return { tokens: 100, contextWindow: 1_000, percent: 10 };
	}

	isCompacting = false;
	compactionInstructions: Array<string | undefined> = [];
	bashCalls: Array<{ command: string; excludeFromContext?: boolean }> = [];

	async compact(instructions?: string) {
		this.compactionInstructions.push(instructions);
		return { summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 48_000, estimatedTokensAfter: 9_500 };
	}

	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean },
	) {
		this.bashCalls.push({ command, ...(options ?? {}) });
		onChunk?.("chunk\n");
		return { output: "chunk\n", exitCode: 0, cancelled: false, truncated: false };
	}

	dispose(): void {
		this.closed = true;
	}
}

class FakeRuntime {
	/** Known models, whether or not credentials exist. */
	readonly catalog: FakeModel[] = [
		{ provider: "anthropic", id: "claude-sonnet-4-6" },
		{ provider: "openai", id: "gpt-5" },
	];
	/** Models with usable credentials. */
	readonly available: FakeModel[] = [...this.catalog];

	getModel(provider: string, id: string): FakeModel | undefined {
		return this.catalog.find((model) => model.provider === provider && model.id === id);
	}

	async getAvailable(): Promise<FakeModel[]> {
		return this.available;
	}

	async settleCredentialWrites(): Promise<void> {}
}

class RecordingPresenter implements Presenter {
	events: AgentSessionEvent[] = [];
	summaries: RunSummary[] = [];

	beginPrompt(): void {}

	handle(event: AgentSessionEvent): void {
		this.events.push(event);
	}

	finish(summary: RunSummary): void {
		this.summaries.push(summary);
	}
}

function fakeAgent(session: FakeSession, runtime = new FakeRuntime()): PiAgent & { closed: boolean } {
	const agent = {
		session: session as unknown as AgentSession,
		modelRuntime: runtime as unknown as ModelRuntime,
		projectTrusted: false,
		closed: false,
		close: async (): Promise<void> => {
			agent.closed = true;
			session.dispose();
		},
	};
	return agent;
}

function controllerWith(agent: PiAgent, open: OpenAgentFn, options: CliOptions = parseArgs([])): {
	controller: AgentController;
	presenter: RecordingPresenter;
} {
	const presenter = new RecordingPresenter();
	return { controller: new AgentController(options, {}, presenter, agent, open), presenter };
}

const failingOpen: OpenAgentFn = async () => {
	throw new Error("cannot open");
};

test("events and prompts flow through the bound session", async () => {
	const session = new FakeSession();
	const { controller, presenter } = controllerWith(fakeAgent(session), failingOpen);

	const summary = await controller.run("hello");
	session.emit({ type: "agent_start" } as AgentSessionEvent);

	assert.equal(session.prompts[0], "hello");
	assert.equal(summary.text, "answer");
	assert.equal(presenter.summaries.length, 1);
	assert.equal(presenter.events.length, 1);
});

test("switching the model keeps the session and reports the clamped thinking level", async () => {
	const session = new FakeSession();
	const { controller } = controllerWith(fakeAgent(session), failingOpen);

	const description = await controller.setModel("openai/gpt-5");

	assert.equal(description, "openai/gpt-5 · thinking: medium");
	assert.deepEqual(session.model, { provider: "openai", id: "gpt-5" });
});

test("unknown and unauthenticated models are rejected without changing the session", async () => {
	const session = new FakeSession();
	const runtime = new FakeRuntime();
	const { controller } = controllerWith(fakeAgent(session, runtime), failingOpen);

	await assert.rejects(() => controller.setModel("openai/does-not-exist"), /Unknown model/);
	await assert.rejects(() => controller.setModel("missing-slash"), /Invalid model/);
	assert.deepEqual(session.model, { provider: "anthropic", id: "claude-sonnet-4-6" });

	runtime.available.pop();
	await assert.rejects(() => controller.setModel("openai/gpt-5"), /no usable credentials/);
	assert.deepEqual(session.model, { provider: "anthropic", id: "claude-sonnet-4-6" });
});

test("thinking levels are clamped by the model and reported back", () => {
	const session = new FakeSession();
	const { controller } = controllerWith(fakeAgent(session), failingOpen);

	assert.equal(controller.setThinking("high"), "high");
	assert.equal(controller.setThinking("xhigh"), "high");
	assert.deepEqual(controller.availableThinkingLevels(), ["off", "low", "medium", "high"]);
	assert.equal(controller.supportsThinking(), true);
});

test("clear opens a fresh session, keeps model and thinking, and rebinds subscriptions", async () => {
	const first = new FakeSession("session-1");
	const second = new FakeSession("session-2");
	first.thinkingLevel = "high";
	const runtime = new FakeRuntime();
	const agent = fakeAgent(first, runtime);
	const calls: Array<{ options: CliOptions; deps: unknown }> = [];
	const open: OpenAgentFn = async (options, _env, deps) => {
		calls.push({ options, deps });
		return fakeAgent(second, runtime);
	};
	const { controller, presenter } = controllerWith(agent, open, parseArgs(["--continue", "--read-only"]));

	await controller.reset();

	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.options.continueSession, false);
	assert.equal(calls[0]?.options.model, "anthropic/claude-sonnet-4-6");
	assert.equal(calls[0]?.options.thinking, "high");
	assert.equal(calls[0]?.options.readOnly, true);
	assert.deepEqual(calls[0]?.deps, { modelRuntime: runtime });

	assert.equal(controller.session.sessionId, "session-2");
	assert.equal(agent.closed, true);
	assert.equal(first.listeners.length, 0, "old subscription removed");

	await controller.run("next question");
	second.emit({ type: "agent_start" } as AgentSessionEvent);
	assert.equal(second.prompts[0], "next question");
	assert.equal(presenter.events.length, 1);
});

test("a failed clear keeps the current session usable", async () => {
	const session = new FakeSession();
	const agent = fakeAgent(session);
	const { controller, presenter } = controllerWith(agent, failingOpen);

	await assert.rejects(() => controller.reset(), /cannot open/);

	assert.equal(controller.session.sessionId, "session-1");
	assert.equal(agent.closed, false);
	session.emit({ type: "agent_start" } as AgentSessionEvent);
	assert.equal(presenter.events.length, 1);
});

test("usage report covers tokens, cost, counts, and context", () => {
	const { controller } = controllerWith(fakeAgent(new FakeSession()), failingOpen);
	const report = controller.usageReport();
	assert.match(report, /Tokens: 10 in \/ 5 out/);
	assert.match(report, /Cost: \$0\.0100/);
	assert.match(report, /Context: 10\.0% \(100\/1,000\)/);
});

test("closing unsubscribes and disposes the agent", async () => {
	const session = new FakeSession();
	const agent = fakeAgent(session);
	const { controller, presenter } = controllerWith(agent, failingOpen);

	await controller.close();
	session.emit({ type: "agent_start" } as AgentSessionEvent);

	assert.equal(agent.closed, true);
	assert.equal(presenter.events.length, 0);
});

test("models are listed as provider/id references", async () => {
	const { controller } = controllerWith(fakeAgent(new FakeSession()), failingOpen);
	assert.deepEqual(await controller.listModels(), ["anthropic/claude-sonnet-4-6", "openai/gpt-5"]);
});

test("compaction runs on demand and reports the size change", async () => {
	const session = new FakeSession();
	const { controller } = controllerWith(fakeAgent(session), failingOpen);

	const report = await controller.compact("keep the API decisions");

	assert.equal(report, "Compacted 48,000 → 9,500 tokens · ctx 10.0% (100/1,000)");
	assert.deepEqual(session.compactionInstructions, ["keep the API decisions"]);
});

test("compaction refuses to start while one is running", async () => {
	const session = new FakeSession();
	session.isCompacting = true;
	const { controller } = controllerWith(fakeAgent(session), failingOpen);

	await assert.rejects(() => controller.compact(), /already in progress/);
	assert.deepEqual(session.compactionInstructions, []);
});

test("bash runs through the session and streams its output", async () => {
	const session = new FakeSession();
	const { controller } = controllerWith(fakeAgent(session), failingOpen);
	const chunks: string[] = [];

	const result = await controller.executeBash("git status", {
		excludeFromContext: true,
		onChunk: (chunk) => chunks.push(chunk),
	});

	assert.deepEqual(chunks, ["chunk\n"]);
	assert.equal(result.exitCode, 0);
	assert.deepEqual(session.bashCalls, [{ command: "git status", excludeFromContext: true }]);
});
