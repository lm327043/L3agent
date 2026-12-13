import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageError } from "./options.js";
import { type PipedInput, readPipedStdin, resolvePrompt } from "./stdin.js";

class FakeInput implements PipedInput {
	isTTY?: boolean | undefined;
	encoding?: string;
	resumed = false;
	private handlers = new Map<string, Array<(...args: never[]) => void>>();

	constructor(
		isTTY: boolean,
		private readonly chunks: string[] = [],
		private readonly failure?: Error,
	) {
		this.isTTY = isTTY;
	}

	setEncoding(encoding: BufferEncoding): void {
		this.encoding = encoding;
	}

	on(event: string, listener: (...args: never[]) => void): void {
		const existing = this.handlers.get(event) ?? [];
		existing.push(listener);
		this.handlers.set(event, existing);
	}

	resume(): void {
		this.resumed = true;
		if (this.failure) {
			this.emit("error", this.failure);
			return;
		}
		for (const chunk of this.chunks) this.emit("data", chunk);
		this.emit("end");
	}

	private emit(event: string, ...args: unknown[]): void {
		for (const handler of this.handlers.get(event) ?? []) (handler as (...values: unknown[]) => void)(...args);
	}
}

test("a terminal stdin is never read", async () => {
	const input = new FakeInput(true, ["ignored"]);
	assert.equal(await readPipedStdin(input), undefined);
	assert.equal(input.resumed, false);
});

test("piped stdin is collected, trimmed, and read as utf8", async () => {
	const input = new FakeInput(false, ["  line one\n", "line two  \n"]);
	assert.equal(await readPipedStdin(input), "line one\nline two");
	assert.equal(input.encoding, "utf8");
});

test("empty or whitespace-only stdin counts as no input", async () => {
	assert.equal(await readPipedStdin(new FakeInput(false, ["", "   \n\t"])), undefined);
});

test("a failing stdin stream resolves without input instead of hanging", async () => {
	assert.equal(await readPipedStdin(new FakeInput(false, [], new Error("EPIPE"))), undefined);
});

test("a missing stdin stream resolves without input", async () => {
	assert.equal(await readPipedStdin(undefined), undefined);
});

test("a positional prompt alone stays one-shot", () => {
	assert.deepEqual(resolvePrompt({ prompt: "Explain this", json: false }), {
		mode: "oneshot",
		prompt: "Explain this",
	});
});

test("piped stdin alone becomes the prompt", () => {
	assert.deepEqual(resolvePrompt({ stdin: "error: boom\n", json: false }), {
		mode: "oneshot",
		prompt: "error: boom",
	});
});

test("piped stdin is prepended to the prompt with a blank line", () => {
	assert.deepEqual(resolvePrompt({ prompt: "Review this diff", stdin: "diff --git a b", json: true }), {
		mode: "oneshot",
		prompt: "diff --git a b\n\nReview this diff",
	});
});

test("no prompt and no stdin starts an interactive session", () => {
	assert.deepEqual(resolvePrompt({ json: false }), { mode: "interactive" });
	assert.deepEqual(resolvePrompt({ prompt: "   ", stdin: "\n", json: false }), { mode: "interactive" });
});

test("json output without any prompt is a usage error", () => {
	assert.throws(() => resolvePrompt({ json: true }), (error: unknown) => {
		assert.ok(error instanceof UsageError);
		assert.match(error.message, /--json requires a one-shot prompt or piped stdin/);
		return true;
	});
});
