import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { CliOptions } from "../options.js";
import type { RunSummary } from "../presenter.js";

/** Bumped when the wire shapes change incompatibly. */
export const DAEMON_PROTOCOL_VERSION = 1;

export interface PromptRequest {
	type: "prompt";
	id: string;
	prompt: string;
	/** Full CLI options; presentation flags are normalized by the server. */
	options: CliOptions;
}

export interface PingRequest {
	type: "ping";
	id: string;
}

export interface ShutdownRequest {
	type: "shutdown";
	id: string;
}

export type DaemonRequest = PromptRequest | PingRequest | ShutdownRequest;

/** Session details sent before a prompt runs, mirroring the local `session_start` payload. */
export interface HelloRecord {
	type: "hello";
	id: string;
	cwd: string;
	sessionId: string;
	sessionFile?: string;
	model: string;
	thinking: string;
	tools: string[];
	projectTrusted: boolean;
	modelFallbackMessage?: string;
}

/** Lossless session event forwarding; the client's own presenters render these. */
export interface EventRecord {
	type: "event";
	id: string;
	event: AgentSessionEvent;
}

export interface ResultRecord {
	type: "result";
	id: string;
	summary: RunSummary;
}

export interface PongRecord {
	type: "pong";
	id: string;
	pid: number;
	version: string;
	protocol: number;
	startedAt: string;
	sessions: number;
}

export interface ShutdownAckRecord {
	type: "shutdown";
	id: string;
}

export interface ErrorRecord {
	type: "error";
	/** Present when the error belongs to one request; absent for connection-level failures. */
	id?: string;
	message: string;
}

export type DaemonRecord = HelloRecord | EventRecord | ResultRecord | PongRecord | ShutdownAckRecord | ErrorRecord;

/** Only these options shape the cached agent session; presentation flags are irrelevant. */
export function sessionKey(options: CliOptions): string {
	return JSON.stringify({
		cwd: options.cwd,
		model: options.model ?? null,
		thinking: options.thinking ?? null,
		maxSteps: options.maxSteps,
		readOnly: options.readOnly,
		extensions: options.extensions,
		noMcp: options.noMcp,
		trust: options.trust ?? null,
		tools: options.tools ?? null,
		excludeTools: options.excludeTools ?? null,
		noSession: options.noSession,
		continueSession: options.continueSession,
		sessionDir: options.sessionDir ?? null,
	});
}

/** One JSON object per line, LF-terminated, matching the CLI's JSONL conventions. */
export function encodeRecord(record: DaemonRequest | DaemonRecord): string {
	return `${JSON.stringify(record)}\n`;
}
