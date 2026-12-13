import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import type { CliOptions } from "../options.js";
import { exitCodeForRun, HumanPresenter, JsonPresenter, type Presenter, type RunSummary } from "../presenter.js";
import {
	encodeRecord,
	type DaemonRecord,
	type PromptRequest,
	type PongRecord,
} from "./protocol.js";

const CONNECT_TIMEOUT_MS = 1_500;

function connectToDaemon(endpoint: string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect(endpoint);
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("Connection timed out"));
		}, CONNECT_TIMEOUT_MS);
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.off("error", reject);
			resolve(socket);
		});
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

/** Collect JSONL records from a socket, invoking the handler in arrival order. */
function subscribeRecords(socket: Socket, onRecord: (record: DaemonRecord) => void, onClosed: () => void): void {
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
			try {
				onRecord(JSON.parse(line) as DaemonRecord);
			} catch {
				// A malformed record is ignored; the stream may still deliver the result.
			}
		}
	});
	socket.on("close", onClosed);
	socket.on("error", () => socket.destroy());
}

/** Returns undefined when no daemon is reachable, so callers can fall back to local execution. */
export async function pingDaemon(endpoint: string): Promise<PongRecord | undefined> {
	let socket: Socket;
	try {
		socket = await connectToDaemon(endpoint);
	} catch {
		return undefined;
	}
	return new Promise<PongRecord | undefined>((resolve) => {
		const timer = setTimeout(() => {
			socket.destroy();
			resolve(undefined);
		}, CONNECT_TIMEOUT_MS);
		const id = randomUUID();
		subscribeRecords(
			socket,
			(record) => {
				if (record.type === "pong" && record.id === id) {
					clearTimeout(timer);
					socket.end();
					resolve(record);
				}
			},
			() => {
				clearTimeout(timer);
				resolve(undefined);
			},
		);
		socket.write(encodeRecord({ type: "ping", id }));
	});
}

/** Ask a reachable daemon to shut down; resolves false when none is running. */
export async function requestDaemonShutdown(endpoint: string): Promise<boolean> {
	let socket: Socket;
	try {
		socket = await connectToDaemon(endpoint);
	} catch {
		return false;
	}
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			socket.destroy();
			resolve(false);
		}, 5_000);
		const id = randomUUID();
		subscribeRecords(
			socket,
			(record) => {
				if (record.type === "shutdown" && record.id === id) {
					clearTimeout(timer);
					socket.end();
					resolve(true);
				}
			},
			() => {
				clearTimeout(timer);
				resolve(false);
			},
		);
		socket.write(encodeRecord({ type: "shutdown", id }));
	});
}

export interface DaemonOneShotResult {
	exitCode: number;
	summary: RunSummary;
}

/**
 * Execute a one-shot prompt through the daemon. Presenters are constructed exactly as in local
 * mode and fed the forwarded (lossless) session events, so human and --json output match a local
 * run byte for byte. Returns undefined when no daemon is listening.
 */
export async function tryDaemonOneShot(
	endpoint: string,
	options: CliOptions,
	prompt: string,
): Promise<DaemonOneShotResult | undefined> {
	let socket: Socket;
	try {
		socket = await connectToDaemon(endpoint);
	} catch {
		return undefined;
	}
	const presenter: Presenter = options.json
		? new JsonPresenter()
		: new HumanPresenter(process.stdout, process.stderr, { showUsage: !options.noUsage });
	const request: PromptRequest = { type: "prompt", id: randomUUID(), prompt, options };
	let interrupted = false;
	const onSigint = (): void => {
		if (interrupted) return;
		interrupted = true;
		process.stderr.write("\nAborting the active run…\n");
		// Losing the connection makes the daemon abort this request's session run.
		socket.destroy();
	};
	process.on("SIGINT", onSigint);
	try {
		return await new Promise<DaemonOneShotResult>((resolve, reject) => {
			let settled = false;
			let helloSeen = false;
			const fail = (error: Error): void => {
				if (settled) return;
				settled = true;
				socket.destroy();
				reject(error);
			};
			subscribeRecords(
				socket,
				(record) => {
					if ("id" in record && record.id !== request.id) return;
					switch (record.type) {
						case "hello":
							helloSeen = true;
							if (record.modelFallbackMessage) process.stderr.write(`${record.modelFallbackMessage}\n`);
							if (options.json) {
								process.stdout.write(
									`${JSON.stringify({
										type: "session_start",
										cwd: record.cwd,
										sessionId: record.sessionId,
										sessionFile: record.sessionFile,
										model: record.model,
										thinking: record.thinking,
										tools: record.tools,
										projectTrusted: record.projectTrusted,
									})}\n`,
								);
							}
							break;
						case "event":
							presenter.handle(record.event);
							break;
						case "result": {
							if (settled) return;
							settled = true;
							presenter.finish(record.summary);
							socket.end();
							resolve({ exitCode: interrupted ? 130 : exitCodeForRun(record.summary), summary: record.summary });
							break;
						}
						case "error":
							fail(new Error(record.message));
							break;
						default:
							break;
					}
				},
				() => {
					if (settled) return;
					if (interrupted) {
						settled = true;
						resolve({ exitCode: 130, summary: { text: "", stopReason: "aborted", sessionId: "" } });
						return;
					}
					fail(
						new Error(
							helloSeen
								? "The daemon closed the connection before the run finished."
								: "The daemon did not accept the prompt.",
						),
					);
				},
			);
			socket.write(encodeRecord(request));
		});
	} finally {
		process.off("SIGINT", onSigint);
	}
}
