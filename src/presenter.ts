import type { AgentSession, AgentSessionEvent, ContextUsage } from "@earendil-works/pi-coding-agent";
import { formatUsageLine, type UsageTotals } from "./usage.js";

export interface Output {
	write(chunk: string): unknown;
}

export interface RunSummary {
	text: string;
	stopReason: string;
	errorMessage?: string;
	warning?: string;
	sessionId: string;
	/** Tokens and cost spent by this prompt only. */
	usage?: UsageTotals;
	/** Cumulative tokens and cost for the whole session. */
	sessionUsage?: UsageTotals;
	/** Context window usage after the prompt settled. */
	context?: ContextUsage;
}

export interface SessionDetails {
	cwd: string;
	sessionId: string;
	sessionFile?: string;
	model: string;
	thinking: string;
	tools: string[];
}

export interface Presenter {
	beginPrompt(): void;
	handle(event: AgentSessionEvent): void;
	finish(summary: RunSummary): void;
}

export function summarizeRun(session: AgentSession): RunSummary {
	const assistant = session.messages.findLast((message) => message.role === "assistant");
	return {
		text: session.getLastAssistantText() ?? "",
		stopReason: assistant?.stopReason ?? "stop",
		...(assistant?.errorMessage ? { errorMessage: assistant.errorMessage } : {}),
		sessionId: session.sessionId,
	};
}

export function exitCodeForRun(summary: RunSummary): number {
	if (summary.stopReason === "aborted") return 130;
	return ["error", "length", "max_steps"].includes(summary.stopReason) ? 1 : 0;
}

export function formatToolArgs(args: unknown, maxLength = 160): string {
	let rendered: string;
	try {
		rendered = JSON.stringify(args) ?? String(args);
	} catch {
		rendered = String(args);
	}
	return rendered.length > maxLength ? `${rendered.slice(0, maxLength - 1)}…` : rendered;
}

export interface HumanPresenterOptions {
	/** Print the per-prompt `[usage]` line to stderr. Defaults to true. */
	showUsage?: boolean;
}

export class HumanPresenter implements Presenter {
	private textOpen = false;
	private wroteText = false;
	private readonly showUsage: boolean;

	constructor(
		private readonly stdout: Output = process.stdout,
		private readonly stderr: Output = process.stderr,
		options: HumanPresenterOptions = {},
	) {
		this.showUsage = options.showUsage ?? true;
	}

	beginPrompt(): void {
		this.textOpen = false;
		this.wroteText = false;
	}

	handle(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type === "text_delta") {
					this.stdout.write(event.assistantMessageEvent.delta);
					this.textOpen = true;
					this.wroteText = true;
				}
				break;
			case "message_end":
				if (event.message.role === "assistant") this.closeTextLine();
				break;
			case "tool_execution_start":
				this.closeTextLine();
				this.stderr.write(`\n[tool] ${event.toolName} ${formatToolArgs(event.args)}\n`);
				break;
			case "tool_execution_end":
				this.stderr.write(
					`[tool] ${event.toolName} ${event.isError ? "failed" : "done"}${event.durationMs === undefined ? "" : ` (${Math.round(event.durationMs)} ms)`}\n`,
				);
				break;
			case "auto_retry_start":
				this.closeTextLine();
				this.stderr.write(`\n[retry ${event.attempt}/${event.maxAttempts}] ${event.errorMessage}\n`);
				break;
			case "compaction_start":
				this.closeTextLine();
				this.stderr.write(`\n[compacting: ${event.reason}]\n`);
				break;
		}
	}

	finish(summary: RunSummary): void {
		if (!this.wroteText && summary.text) {
			this.stdout.write(summary.text);
			this.textOpen = true;
		}
		this.closeTextLine();
		if (summary.stopReason === "length") this.stderr.write("Response stopped at the model output limit.\n");
		if (summary.warning) this.stderr.write(`${summary.warning}\n`);
		if (summary.errorMessage) this.stderr.write(`Model error: ${summary.errorMessage}\n`);
		if (this.showUsage && summary.usage) {
			this.stderr.write(`${formatUsageLine(summary.usage, summary.context)}\n`);
		}
	}

	private closeTextLine(): void {
		if (!this.textOpen) return;
		this.stdout.write("\n");
		this.textOpen = false;
	}
}

export class JsonPresenter implements Presenter {
	constructor(private readonly stdout: Output = process.stdout) {}

	beginPrompt(): void {}

	handle(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type === "text_delta") {
					this.write({ type: "text", delta: event.assistantMessageEvent.delta });
				}
				break;
			case "tool_execution_start":
				this.write({
					type: "tool_start",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
				});
				break;
			case "tool_execution_end":
				this.write({
					type: "tool_end",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					isError: event.isError,
					durationMs: event.durationMs,
				});
				break;
			case "agent_settled":
				this.write({ type: "settled", aborted: event.aborted });
				break;
			case "auto_retry_start":
				this.write({
					type: "retry",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
				});
				break;
		}
	}

	finish(summary: RunSummary): void {
		this.write({ type: "result", ...summary });
	}

	private write(value: unknown): void {
		this.stdout.write(`${JSON.stringify(value)}\n`);
	}
}
