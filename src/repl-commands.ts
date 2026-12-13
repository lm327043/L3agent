import { THINKING_LEVELS, type ThinkingLevel } from "./options.js";

export type ReplCommand =
	| { kind: "help" }
	| { kind: "model"; reference?: string }
	| { kind: "thinking"; level?: ThinkingLevel }
	| { kind: "clear" }
	| { kind: "compact"; instructions?: string }
	| { kind: "cost" }
	| { kind: "tools" }
	| { kind: "skills" }
	| { kind: "session" }
	| { kind: "bash"; command: string; excludeFromContext: boolean }
	| { kind: "exit" }
	| { kind: "prompt"; text: string }
	| { kind: "unknown"; name: string }
	| { kind: "error"; message: string };

function isThinkingLevel(value: string): value is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Parse one REPL line. Blank input returns null; `!` runs a shell command, anything else without a leading slash is a prompt. */
export function parseReplCommand(line: string): ReplCommand | null {
	const input = line.trim();
	if (input.length === 0) return null;
	if (input.startsWith("!")) {
		// `!!` mirrors Pi: the command still runs, but its output stays out of the model's context.
		const excludeFromContext = input.startsWith("!!");
		const command = input.slice(excludeFromContext ? 2 : 1).trim();
		if (command.length === 0) {
			return { kind: "error", message: "! needs a shell command, for example !git status" };
		}
		return { kind: "bash", command, excludeFromContext };
	}
	if (!input.startsWith("/")) return { kind: "prompt", text: input };

	const separator = input.search(/\s/);
	const name = separator === -1 ? input : input.slice(0, separator);
	const argument = separator === -1 ? "" : input.slice(separator + 1).trim();

	switch (name) {
		case "/help":
			return argument ? { kind: "error", message: "/help takes no arguments" } : { kind: "help" };
		case "/model":
			return argument ? { kind: "model", reference: argument } : { kind: "model" };
		case "/thinking":
			if (!argument) return { kind: "thinking" };
			if (!isThinkingLevel(argument)) {
				return { kind: "error", message: `Invalid thinking level "${argument}". Choose: ${THINKING_LEVELS.join(", ")}` };
			}
			return { kind: "thinking", level: argument };
		case "/clear":
			return argument ? { kind: "error", message: "/clear takes no arguments" } : { kind: "clear" };
		case "/compact":
			return { kind: "compact", ...(argument ? { instructions: argument } : {}) };
		case "/cost":
			return argument ? { kind: "error", message: "/cost takes no arguments" } : { kind: "cost" };
		case "/tools":
			return { kind: "tools" };
		case "/skills":
			return argument ? { kind: "error", message: "/skills takes no arguments" } : { kind: "skills" };
		case "/session":
			return { kind: "session" };
		case "/exit":
		case "/quit":
			return { kind: "exit" };
		default:
			return { kind: "unknown", name };
	}
}
