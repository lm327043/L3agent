import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentSession, AgentSessionEvent, ModelRuntime, SessionStats } from "@earendil-works/pi-coding-agent";
import type { OpenAgentFn } from "../controller.js";
import { parseArgs, type CliOptions } from "../options.js";
import { pingDaemon, requestDaemonShutdown } from "./client.js";
import { daemonEndpoint } from "./paths.js";
import { encodeRecord, sessionKey, type DaemonRecord } from "./protocol.js";
import { DaemonServer } from "./server.js";

class FakeSession {
	readonly sessionId: string;
	sessionFile: string | undefined = "/sessions/fake.jsonl";
	model = { provider: "anthropic", id: "claude-sonnet-4-6" };
	thinkingLevel = "medium";
	messages: unknown[] = [{ role: "assistant", stopReason: "stop" }];
	listeners: Array<(event: AgentSessionEvent) => void> = [];
	prompts: string[] = [];
	closed = false;

	constructor(sessionId: string) {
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
		this.emit({ type: "turn_start" } as AgentSessionEvent);
		this.emit({
			type: "message_update",
			usage: {},
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `answer:${text}` },
		} as unknown as AgentSessionEvent);
		this.emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
	}

	async abort(): Promise<void> {}
	getActiveToolNames(): string[] {
		return ["read", "bash"];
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
	dispose(): void {
		this.closed = true;
	}
}

interface OpenCall {
	options: CliOptions;
	session: FakeSession;
}

function fakeOpen(calls: OpenCall[]): OpenAgentFn {
	return async (options) => {
		const session = new FakeSession(`session-${calls.length + 1}`);
		calls.push({ options, session });
		return {
			session: session as unknown as AgentSession,
			modelRuntime: {} as ModelRuntime,
			projectTrusted: true,
			close: async () => session.dispose(),
		};
	};
}

async function withDaemon(
	calls: OpenCall[],
	fn: (endpoint: string, server: DaemonServer) => Promise<void>,
	onShutdown?: (server: DaemonServer) => void,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "l3a-daemon-test-"));
	const endpoint = daemonEndpoint(dir);
	const server = new DaemonServer({
		endpoint,
		env: {},
		idleTimeoutMs: 0,
		open: fakeOpen(calls),
		...(onShutdown ? { onShutdown: () => onShutdown(server) } : {}),
	});
	await server.start();
	try {
		await fn(endpoint, server);
	} finally {
		await server.shutdown();
		await rm(dir, { recursive: true, force: true });
	}
}

/** Send one prompt over a raw socket and collect records until the result or an error arrives. */
function promptOverSocket(endpoint: string, options: CliOptions, prompt: string): Promise<DaemonRecord[]> {
	return new Promise((resolve, reject) => {
		const socket = connect(endpoint);
		const records: DaemonRecord[] = [];
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => {
			socket.write(encodeRecord({ type: "prompt", id: randomUUID(), prompt, options }));
		});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (line.length === 0) continue;
				const record = JSON.parse(line) as DaemonRecord;
				records.push(record);
				if (record.type === "result" || record.type === "error") {
					socket.end();
					resolve(records);
					return;
				}
			}
		});
		socket.on("error", reject);
		setTimeout(() => reject(new Error("prompt timed out")), 5_000).unref();
	});
}

test("sessionKey ignores presentation flags and separates agent settings", () => {
	const base = parseArgs(["--json", "--no-usage", "hi"], "/repo");
	const presentation = parseArgs(["--no-stdin", "--local", "hi"], "/repo");
	assert.equal(sessionKey(base), sessionKey(presentation));
	assert.notEqual(sessionKey(base), sessionKey(parseArgs(["--read-only", "hi"], "/repo")));
	assert.notEqual(sessionKey(base), sessionKey(parseArgs(["hi"], "/other")));
});

test("serves prompts over IPC with hello, lossless events and a result", async () => {
	const calls: OpenCall[] = [];
	await withDaemon(calls, async (endpoint) => {
		const options = parseArgs(["--local", "ignored"], "/repo");
		const records = await promptOverSocket(endpoint, options, "hello");
		const hello = records.find((record) => record.type === "hello");
		assert.ok(hello && hello.type === "hello");
		assert.equal(hello.sessionId, "session-1");
		assert.equal(hello.model, "anthropic/claude-sonnet-4-6");
		assert.equal(hello.projectTrusted, true);
		const event = records.find((record) => record.type === "event" && record.event.type === "message_update");
		assert.ok(event && event.type === "event");
		const result = records.find((record) => record.type === "result");
		assert.ok(result && result.type === "result");
		assert.equal(result.summary.text, "answer");
		assert.equal(result.summary.stopReason, "stop");
		assert.equal(calls.length, 1);
		// The server normalizes client presentation flags before opening the agent.
		assert.equal(calls[0]!.options.local, true);
		assert.equal(calls[0]!.options.json, false);
		assert.deepEqual(calls[0]!.session.prompts, ["hello"]);
	});
});

test("reuses the cached session for identical options and separates different ones", async () => {
	const calls: OpenCall[] = [];
	await withDaemon(calls, async (endpoint, server) => {
		const options = parseArgs(["hi"], "/repo");
		await promptOverSocket(endpoint, options, "first");
		await promptOverSocket(endpoint, options, "second");
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0]!.session.prompts, ["first", "second"]);
		assert.equal(server.sessionCount, 1);

		await promptOverSocket(endpoint, parseArgs(["--read-only", "hi"], "/repo"), "third");
		assert.equal(calls.length, 2);
		assert.equal(server.sessionCount, 2);

		const pong = await pingDaemon(endpoint);
		assert.ok(pong);
		assert.equal(pong.sessions, 2);
		assert.equal(pong.pid, process.pid);
	});
});

test("shutdown acknowledges, closes cached sessions and stops listening", async () => {
	const calls: OpenCall[] = [];
	const dir = await mkdtemp(join(tmpdir(), "l3a-daemon-test-"));
	const endpoint = daemonEndpoint(dir);
	const server = new DaemonServer({
		endpoint,
		env: {},
		idleTimeoutMs: 0,
		open: fakeOpen(calls),
		onShutdown: () => void server.shutdown(),
	});
	await server.start();
	try {
		await promptOverSocket(endpoint, parseArgs(["hi"], "/repo"), "hello");
		assert.equal(await requestDaemonShutdown(endpoint), true);
		// Give the asynchronous shutdown a moment to finish closing the listener.
		for (let attempt = 0; attempt < 50 && (await pingDaemon(endpoint)); attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(await pingDaemon(endpoint), undefined);
		assert.equal(calls[0]!.session.closed, true);
	} finally {
		await server.shutdown();
		await rm(dir, { recursive: true, force: true });
	}
});

test("ping returns undefined when no daemon is listening", async () => {
	const dir = await mkdtemp(join(tmpdir(), "l3a-daemon-test-"));
	try {
		assert.equal(await pingDaemon(daemonEndpoint(dir)), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
