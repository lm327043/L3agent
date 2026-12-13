import { UsageError } from "./options.js";

/** The subset of a readable stream needed to collect piped input. */
export interface PipedInput {
	isTTY?: boolean | undefined;
	setEncoding(encoding: BufferEncoding): unknown;
	on(event: "data", listener: (chunk: string) => void): unknown;
	on(event: "end", listener: () => void): unknown;
	on(event: "error", listener: (error: unknown) => void): unknown;
	resume(): unknown;
}

/**
 * Read everything piped into stdin. Returns undefined for a terminal, for empty input,
 * and when the stream fails, so a broken pipe never blocks the CLI.
 */
export function readPipedStdin(stream: PipedInput | undefined): Promise<string | undefined> {
	if (!stream || stream.isTTY) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		let data = "";
		let settled = false;
		const finish = (value: string | undefined): void => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		stream.setEncoding("utf8");
		stream.on("data", (chunk) => {
			data += chunk;
		});
		stream.on("end", () => {
			const text = data.trim();
			finish(text.length > 0 ? text : undefined);
		});
		stream.on("error", () => finish(undefined));
		stream.resume();
	});
}

export type PromptTarget = { mode: "interactive" } | { mode: "oneshot"; prompt: string };

export interface PromptInputs {
	prompt?: string | undefined;
	stdin?: string | undefined;
	json: boolean;
}

/**
 * Decide between an interactive session and a single prompt. Piped stdin becomes context that is
 * prepended to the positional prompt, separated by a blank line; on its own it is the prompt.
 */
export function resolvePrompt(inputs: PromptInputs): PromptTarget {
	const stdin = inputs.stdin?.trim() ? inputs.stdin.trim() : undefined;
	const prompt = inputs.prompt?.trim() ? inputs.prompt : undefined;
	if (stdin === undefined && prompt === undefined) {
		if (inputs.json) throw new UsageError("--json requires a one-shot prompt or piped stdin");
		return { mode: "interactive" };
	}
	const parts = [stdin, prompt].filter((part): part is string => part !== undefined);
	return { mode: "oneshot", prompt: parts.join("\n\n") };
}
