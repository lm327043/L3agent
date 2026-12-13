import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReplCommand } from "./repl-commands.js";

test("blank input produces no command", () => {
	assert.equal(parseReplCommand(""), null);
	assert.equal(parseReplCommand("   \t "), null);
});

test("text without a leading slash is a prompt, trimmed", () => {
	assert.deepEqual(parseReplCommand("  explain this repo  "), { kind: "prompt", text: "explain this repo" });
	assert.deepEqual(parseReplCommand("/not-a-command but text"), { kind: "unknown", name: "/not-a-command" });
});

test("commands without arguments", () => {
	assert.deepEqual(parseReplCommand("/help"), { kind: "help" });
	assert.deepEqual(parseReplCommand("/clear"), { kind: "clear" });
	assert.deepEqual(parseReplCommand("/cost"), { kind: "cost" });
	assert.deepEqual(parseReplCommand("/tools"), { kind: "tools" });
	assert.deepEqual(parseReplCommand("/skills"), { kind: "skills" });
	assert.deepEqual(parseReplCommand("/session"), { kind: "session" });
	assert.deepEqual(parseReplCommand("/model"), { kind: "model" });
	assert.deepEqual(parseReplCommand("/thinking"), { kind: "thinking" });
});

test("compact takes optional instructions", () => {
	assert.deepEqual(parseReplCommand("/compact"), { kind: "compact" });
	assert.deepEqual(parseReplCommand("/compact  keep the API decisions "), {
		kind: "compact",
		instructions: "keep the API decisions",
	});
});

test("! runs a shell command and !! keeps its output out of the context", () => {
	assert.deepEqual(parseReplCommand("!git status"), {
		kind: "bash",
		command: "git status",
		excludeFromContext: false,
	});
	assert.deepEqual(parseReplCommand("  !!npm run build  "), {
		kind: "bash",
		command: "npm run build",
		excludeFromContext: true,
	});
	const empty = parseReplCommand("!");
	assert.equal(empty?.kind, "error");
	assert.match(empty?.kind === "error" ? empty.message : "", /needs a shell command/);
});

test("exit aliases", () => {
	assert.deepEqual(parseReplCommand("/exit"), { kind: "exit" });
	assert.deepEqual(parseReplCommand("/quit"), { kind: "exit" });
});

test("model and thinking arguments", () => {
	assert.deepEqual(parseReplCommand("/model anthropic/claude-sonnet-4-6"), {
		kind: "model",
		reference: "anthropic/claude-sonnet-4-6",
	});
	assert.deepEqual(parseReplCommand("/model   openrouter/openai/gpt-5  "), {
		kind: "model",
		reference: "openrouter/openai/gpt-5",
	});
	assert.deepEqual(parseReplCommand("/thinking high"), { kind: "thinking", level: "high" });
});

test("invalid thinking levels are reported without touching the session", () => {
	const command = parseReplCommand("/thinking infinite");
	assert.equal(command?.kind, "error");
	assert.match(command?.kind === "error" ? command.message : "", /Invalid thinking level "infinite"/);
});

test("argument-free commands reject arguments", () => {
	for (const line of ["/help me", "/clear now", "/cost all", "/skills all"]) {
		const command = parseReplCommand(line);
		assert.equal(command?.kind, "error", line);
	}
});

test("unknown slash commands are reported by name", () => {
	assert.deepEqual(parseReplCommand("/resume"), { kind: "unknown", name: "/resume" });
});
