import { createServer, type Server, type Socket } from "node:net";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AgentController, type OpenAgentFn } from "../controller.js";
import type { CliOptions } from "../options.js";
import type { Presenter } from "../presenter.js";
import { openAgent, createModelRuntime, resolveAgentDir } from "../session.js";
import { VERSION } from "../version.js";
import { encodeRecord, sessionKey, type DaemonRequest, type PromptRequest } from "./protocol.js";

/** Writes forwarded prompt activity for one in-flight request onto its client socket. */
class SocketPresenter implements Presenter {
	constructor(
		private readonly socket: Socket,
		private readonly id: string,
	) {}

	beginPrompt(): void {}

	handle(event: Parameters<Presenter["handle"]>[0]): void {
		this.write({ type: "event", id: this.id, event });
	}

	finish(summary: Parameters<Presenter["finish"]>[0]): void {
		this.write({ type: "result", id: this.id, summary });
	}

	private write(record: Parameters<typeof encodeRecord>[0]): void {
		if (!this.socket.destroyed && this.socket.writable) this.socket.write(encodeRecord(record));
	}
}

/**
 * A cached session outlives individual requests, so its presenter is stable while the socket it
 * forwards to changes per request. Events are dropped while no request is active (none should be
 * produced then anyway).
 */
class SwitchablePresenter implements Presenter {
	current: SocketPresenter | undefined;

	beginPrompt(): void {
		this.current?.beginPrompt();
	}

	handle(event: Parameters<Presenter["handle"]>[0]): void {
		this.current?.handle(event);
	}

	finish(summary: Parameters<Presenter["finish"]>[0]): void {
		this.current?.finish(summary);
	}
}

interface SessionEntry {
	key: string;
	controller: AgentController;
	presenter: SwitchablePresenter;
	/** Serializes prompts on this session; concurrent requests wait their turn. */
	queue: Promise<void>;
	lastUsed: number;
	running: boolean;
}

export interface DaemonServerOptions {
	endpoint: string;
	env: NodeJS.ProcessEnv;
	/** Close sessions after this much idle time. 0 disables reaping. */
	idleTimeoutMs: number;
	/** Test seam; production uses the real openAgent with a shared ModelRuntime. */
	open?: OpenAgentFn;
	/** Called after a shutdown request has been acknowledged. */
	onShutdown?: () => void;
}

const REAP_INTERVAL_MS = 60_000;

export class DaemonServer {
	private server: Server | undefined;
	private readonly entries = new Map<string, SessionEntry>();
	private readonly pending = new Map<string, Promise<SessionEntry>>();
	private readonly sockets = new Set<Socket>();
	private readonly activeRuns = new Map<string, SessionEntry>();
	private readonly startedAt = new Date();
	private reaper: NodeJS.Timeout | undefined;
	private runtime: Promise<ModelRuntime> | undefined;
	private closing = false;

	constructor(private readonly options: DaemonServerOptions) {}

	get sessionCount(): number {
		return this.entries.size;
	}

	async start(): Promise<void> {
		if (this.server) throw new Error("Daemon server is already started");
		const server = createServer((socket) => this.handleConnection(socket));
		this.server = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.options.endpoint, () => {
				server.off("error", reject);
				resolve();
			});
		});
		if (this.options.idleTimeoutMs > 0) {
			this.reaper = setInterval(() => void this.reapIdle(), REAP_INTERVAL_MS);
			this.reaper.unref();
		}
	}

	private handleConnection(socket: Socket): void {
		if (this.closing) {
			socket.destroy();
			return;
		}
		this.sockets.add(socket);
		// A disconnecting client cancels the prompts it owns, mirroring Ctrl+C in local mode.
		const ownedPrompts = new Set<string>();
		socket.on("close", () => {
			this.sockets.delete(socket);
			for (const id of ownedPrompts) {
				const entry = this.activeRuns.get(id);
				if (entry) void entry.controller.session.abort().catch(() => {});
			}
		});
		socket.on("error", () => socket.destroy());
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (line.length === 0) continue;
				void this.handleLine(socket, line, ownedPrompts);
			}
		});
	}

	private async handleLine(socket: Socket, line: string, ownedPrompts: Set<string>): Promise<void> {
		let request: DaemonRequest;
		try {
			request = JSON.parse(line) as DaemonRequest;
		} catch {
			this.writeTo(socket, { type: "error", message: "Invalid JSON request" });
			return;
		}
		try {
			switch (request.type) {
				case "ping":
					this.writeTo(socket, {
						type: "pong",
						id: request.id,
						pid: process.pid,
						version: VERSION,
						protocol: 1,
						startedAt: this.startedAt.toISOString(),
						sessions: this.sessionCount,
					});
					return;
				case "shutdown":
					this.writeTo(socket, { type: "shutdown", id: request.id });
					this.options.onShutdown?.();
					return;
				case "prompt":
					ownedPrompts.add(request.id);
					await this.enqueuePrompt(socket, request);
					return;
				default:
					this.writeTo(socket, { type: "error", message: "Unknown request type" });
			}
		} catch (error) {
			const id = "id" in request ? request.id : undefined;
			this.writeTo(socket, {
				type: "error",
				...(id !== undefined ? { id } : {}),
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private async enqueuePrompt(socket: Socket, request: PromptRequest): Promise<void> {
		const key = sessionKey(request.options);
		const entry = await this.acquire(key, request.options);
		if (this.closing) {
			this.writeTo(socket, { type: "error", id: request.id, message: "Daemon is shutting down" });
			return;
		}
		// Queue behind any prompt already running on this session.
		entry.queue = entry.queue.then(() => this.executePrompt(socket, entry, request));
		await entry.queue;
	}

	private async executePrompt(socket: Socket, entry: SessionEntry, request: PromptRequest): Promise<void> {
		entry.running = true;
		entry.lastUsed = Date.now();
		this.activeRuns.set(request.id, entry);
		const controller = entry.controller;
		const { session } = controller;
		const model = session.model;
		this.writeTo(socket, {
			type: "hello",
			id: request.id,
			cwd: request.options.cwd,
			sessionId: session.sessionId,
			...(session.sessionFile ? { sessionFile: session.sessionFile } : {}),
			model: model ? `${model.provider}/${model.id}` : "(none)",
			thinking: session.thinkingLevel,
			tools: session.getActiveToolNames(),
			projectTrusted: controller.projectTrusted,
			...(controller.modelFallbackMessage ? { modelFallbackMessage: controller.modelFallbackMessage } : {}),
		});
		entry.presenter.current = new SocketPresenter(socket, request.id);
		try {
			await controller.run(request.prompt);
		} catch (error) {
			this.writeTo(socket, {
				type: "error",
				id: request.id,
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			entry.presenter.current = undefined;
			entry.running = false;
			entry.lastUsed = Date.now();
			this.activeRuns.delete(request.id);
		}
	}

	/** Reuse the session for this configuration, or build it (deduplicated across waiters). */
	private acquire(key: string, options: CliOptions): Promise<SessionEntry> {
		const existing = this.entries.get(key);
		if (existing) return Promise.resolve(existing);
		const pending = this.pending.get(key);
		if (pending) return pending;
		const created = this.createEntry(key, options).finally(() => this.pending.delete(key));
		this.pending.set(key, created);
		return created;
	}

	private async createEntry(key: string, options: CliOptions): Promise<SessionEntry> {
		// The daemon owns execution; client presentation flags must not leak into the session.
		const agentOptions: CliOptions = { ...options, json: false, local: true, viaDaemon: false };
		const open = this.options.open ?? openAgent;
		const deps = this.options.open
			? undefined
			: { modelRuntime: await this.getRuntime() };
		const agent = await open(agentOptions, this.options.env, deps);
		const presenter = new SwitchablePresenter();
		const entry: SessionEntry = {
			key,
			controller: new AgentController(agentOptions, this.options.env, presenter, agent, open),
			presenter,
			queue: Promise.resolve(),
			lastUsed: Date.now(),
			running: false,
		};
		this.entries.set(key, entry);
		return entry;
	}

	private getRuntime(): Promise<ModelRuntime> {
		this.runtime ??= createModelRuntime(resolveAgentDir(this.options.env));
		return this.runtime;
	}

	private async reapIdle(): Promise<void> {
		const cutoff = Date.now() - this.options.idleTimeoutMs;
		const idle = [...this.entries.values()].filter((entry) => !entry.running && entry.lastUsed < cutoff);
		for (const entry of idle) {
			this.entries.delete(entry.key);
			// Wait for queued work that may have started after the filter ran.
			await entry.queue.catch(() => {});
			if (!entry.running) await entry.controller.close().catch(() => {});
			else this.entries.set(entry.key, entry);
		}
	}

	private writeTo(socket: Socket, record: Parameters<typeof encodeRecord>[0]): void {
		if (!socket.destroyed && socket.writable) socket.write(encodeRecord(record));
	}

	async shutdown(): Promise<void> {
		if (this.closing) return;
		this.closing = true;
		if (this.reaper) clearInterval(this.reaper);
		for (const entry of this.entries.values()) {
			if (entry.running) await entry.controller.session.abort().catch(() => {});
		}
		for (const entry of this.entries.values()) {
			await entry.queue.catch(() => {});
			await entry.controller.close().catch(() => {});
		}
		this.entries.clear();
		for (const socket of this.sockets) socket.destroy();
		this.sockets.clear();
		if (this.runtime) await this.runtime.then((runtime) => runtime.settleCredentialWrites()).catch(() => {});
		const server = this.server;
		this.server = undefined;
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				// All sockets are destroyed above, so close() should not block; guard anyway.
				setTimeout(resolve, 2_000).unref();
			});
		}
	}
}
