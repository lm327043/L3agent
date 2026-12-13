export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type DaemonCommand = "run" | "start" | "stop" | "status";

const DAEMON_COMMANDS: readonly DaemonCommand[] = ["run", "start", "stop", "status"];

export const DEFAULT_IDLE_TIMEOUT_MINUTES = 30;

export interface CliOptions {
	cwd: string;
	model?: string;
	thinking?: ThinkingLevel;
	maxSteps: number;
	readOnly: boolean;
	extensions: boolean;
	/** Skip the built-in MCP integration (`mcp.json` servers, tool search and codemode). */
	noMcp: boolean;
	/** Trust this project's `.pi` resources for this run; undefined keeps the stored or default decision. */
	trust?: boolean;
	/** Tool allowlist passed to Pi; `+name` / `-name` entries adjust the default selection instead. */
	tools?: string[];
	/** Tool denylist applied after `tools`; names or `*` patterns. */
	excludeTools?: string[];
	noSession: boolean;
	continueSession: boolean;
	sessionDir?: string;
	json: boolean;
	/** Ignore piped stdin even when stdin is not a terminal. */
	noStdin: boolean;
	/** Do not print the per-prompt `[usage]` line in human output. */
	noUsage: boolean;
	listModels: boolean;
	help: boolean;
	version: boolean;
	prompt?: string;
	/** Set when invoked as `l3a daemon <command>`. */
	daemonCommand?: DaemonCommand;
	/** Skip the daemon and run in-process even when one is reachable. */
	local: boolean;
	/** Require daemon execution; fail instead of falling back to a local process. */
	viaDaemon: boolean;
	/** Daemon idle-session retention. */
	idleTimeoutMs: number;
}

export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

function isThinkingLevel(value: string): value is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(value);
}

function valueAfter(argv: readonly string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.length === 0) {
		throw new UsageError(`${flag} requires a value`);
	}
	return value;
}

/** Collect a comma-separated list; repeating the flag appends to it. */
function appendList(current: string[] | undefined, value: string, flag: string): string[] {
	const entries = value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (entries.length === 0) throw new UsageError(`${flag} requires at least one tool name or pattern`);
	return [...(current ?? []), ...entries];
}

/**
 * Pi reads a list of only `+name` / `-name` entries as additions to and removals from the default
 * selection, and throws when such entries are mixed with plain names. Fail before any SDK call.
 */
function assertToolListIsConsistent(entries: readonly string[], flag: string): void {
	const adjusted = entries.filter((entry) => entry.startsWith("+") || entry.startsWith("-"));
	if (adjusted.length > 0 && adjusted.length !== entries.length) {
		throw new UsageError(`${flag} cannot mix +name/-name entries with plain tool names`);
	}
}

/** Parse CLI arguments without performing I/O or loading the SDK. */
export function parseArgs(argv: readonly string[], defaultCwd = process.cwd()): CliOptions {
	const options: CliOptions = {
		cwd: defaultCwd,
		maxSteps: 20,
		readOnly: false,
		extensions: false,
		noMcp: false,
		noSession: false,
		continueSession: false,
		json: false,
		noStdin: false,
		noUsage: false,
		listModels: false,
		help: false,
		version: false,
		local: false,
		viaDaemon: false,
		idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MINUTES * 60_000,
	};
	let args = argv;
	if (argv[0] === "daemon") {
		const command = argv[1] as DaemonCommand | undefined;
		if (!command || !DAEMON_COMMANDS.includes(command)) {
			throw new UsageError("Usage: l3a daemon run|start|stop|status");
		}
		options.daemonCommand = command;
		args = argv.slice(2);
	}
	const promptParts: string[] = [];
	let positionalOnly = false;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (positionalOnly) {
			promptParts.push(arg);
			continue;
		}
		if (arg === "--") {
			positionalOnly = true;
			continue;
		}

		switch (arg) {
			case "-h":
			case "--help":
				options.help = true;
				break;
			case "-V":
			case "--version":
				options.version = true;
				break;
			case "-C":
			case "--cwd":
				options.cwd = valueAfter(args, index, arg);
				index += 1;
				break;
			case "-m":
			case "--model":
				options.model = valueAfter(args, index, arg);
				index += 1;
				break;
			case "-t":
			case "--thinking": {
				const value = valueAfter(args, index, arg);
				if (!isThinkingLevel(value)) {
					throw new UsageError(`Invalid thinking level "${value}". Choose: ${THINKING_LEVELS.join(", ")}`);
				}
				options.thinking = value;
				index += 1;
				break;
			}
			case "--max-steps": {
				const value = valueAfter(args, index, arg);
				const maxSteps = Number(value);
				if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 1000) {
					throw new UsageError("--max-steps must be an integer between 1 and 1000");
				}
				options.maxSteps = maxSteps;
				index += 1;
				break;
			}
			case "--read-only":
				options.readOnly = true;
				break;
			case "--extensions":
				options.extensions = true;
				break;
			case "--no-mcp":
				options.noMcp = true;
				break;
			case "--trust":
				if (options.trust === false) throw new UsageError("--trust and --no-trust cannot be used together");
				options.trust = true;
				break;
			case "--no-trust":
				if (options.trust === true) throw new UsageError("--trust and --no-trust cannot be used together");
				options.trust = false;
				break;
			case "--tools":
				options.tools = appendList(options.tools, valueAfter(args, index, arg), arg);
				index += 1;
				break;
			case "--exclude-tools":
				options.excludeTools = appendList(options.excludeTools, valueAfter(args, index, arg), arg);
				index += 1;
				break;
			case "--no-session":
				options.noSession = true;
				break;
			case "-c":
			case "--continue":
				options.continueSession = true;
				break;
			case "--session-dir":
				options.sessionDir = valueAfter(args, index, arg);
				index += 1;
				break;
			case "--json":
				options.json = true;
				break;
			case "--no-stdin":
				options.noStdin = true;
				break;
			case "--no-usage":
				options.noUsage = true;
				break;
			case "--local":
				options.local = true;
				break;
			case "--daemon":
				options.viaDaemon = true;
				break;
			case "--idle-timeout": {
				const value = valueAfter(args, index, arg);
				const minutes = Number(value);
				if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 10_080) {
					throw new UsageError("--idle-timeout must be whole minutes between 0 (never reap) and 10080");
				}
				options.idleTimeoutMs = minutes * 60_000;
				index += 1;
				break;
			}
			case "--list-models":
				options.listModels = true;
				break;
			default:
				if (arg.startsWith("-")) {
					throw new UsageError(`Unknown option: ${arg}`);
				}
				promptParts.push(arg);
		}
	}

	if (promptParts.length > 0) {
		const prompt = promptParts.join(" ");
		if (prompt.trim().length === 0) throw new UsageError("The prompt cannot be empty");
		options.prompt = prompt;
	}
	if (options.local && options.viaDaemon) {
		throw new UsageError("--local and --daemon cannot be used together");
	}
	if (options.daemonCommand && options.prompt !== undefined) {
		throw new UsageError("The daemon subcommand does not take a prompt");
	}
	if (options.noSession && options.continueSession) {
		throw new UsageError("--no-session and --continue cannot be used together");
	}
	if (options.noSession && options.sessionDir) {
		throw new UsageError("--session-dir has no effect with --no-session");
	}
	if (options.readOnly && options.tools) {
		throw new UsageError("--read-only and --tools cannot be used together");
	}
	if (options.tools) assertToolListIsConsistent(options.tools, "--tools");
	// "--json needs a prompt" is checked after piped stdin is read, so `--json` with stdin works.
	if (options.listModels && options.prompt !== undefined) {
		throw new UsageError("--list-models cannot be combined with a prompt");
	}
	return options;
}

/** Split at the first slash so provider IDs remain separate from model IDs containing slashes. */
export function parseModelReference(reference: string): { provider: string; id: string } {
	const separator = reference.indexOf("/");
	if (separator <= 0 || separator === reference.length - 1) {
		throw new UsageError(`Invalid model "${reference}". Use provider/model-id, for example anthropic/claude-sonnet-4-6`);
	}
	return {
		provider: reference.slice(0, separator),
		id: reference.slice(separator + 1),
	};
}
