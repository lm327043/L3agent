import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs, parseModelReference, UsageError } from "./options.js";

test("defaults to an interactive session in the supplied cwd", () => {
	const options = parseArgs([], "/workspace");
	assert.equal(options.cwd, "/workspace");
	assert.equal(options.prompt, undefined);
	assert.equal(options.readOnly, false);
	assert.equal(options.noSession, false);
	assert.equal(options.maxSteps, 20);
	assert.equal(options.noStdin, false);
	assert.equal(options.noUsage, false);
});

test("parses model, session, safety, and output options", () => {
	const options = parseArgs([
		"--cwd", "/repo",
		"--model", "openrouter/openai/gpt-5",
		"--thinking", "high",
		"--read-only",
		"--max-steps", "42",
		"--extensions",
		"--continue",
		"--session-dir", "/sessions",
		"--json",
		"Review", "src",
	]);
	assert.equal(options.cwd, "/repo");
	assert.equal(options.model, "openrouter/openai/gpt-5");
	assert.equal(options.thinking, "high");
	assert.equal(options.readOnly, true);
	assert.equal(options.maxSteps, 42);
	assert.equal(options.extensions, true);
	assert.equal(options.continueSession, true);
	assert.equal(options.sessionDir, "/sessions");
	assert.equal(options.json, true);
	assert.equal(options.prompt, "Review src");
});

test("supports option-like prompt text after --", () => {
	const options = parseArgs(["--no-session", "--", "--not-an-option"]);
	assert.equal(options.prompt, "--not-an-option");
	assert.equal(options.noSession, true);
});

test("parses the stdin and usage switches", () => {
	const options = parseArgs(["--no-stdin", "--no-usage", "Review"]);
	assert.equal(options.noStdin, true);
	assert.equal(options.noUsage, true);
	assert.equal(options.prompt, "Review");
});

test("parses the project trust switches", () => {
	assert.equal(parseArgs([]).trust, undefined);
	assert.equal(parseArgs(["--trust"]).trust, true);
	assert.equal(parseArgs(["--no-trust"]).trust, false);
	assert.throws(() => parseArgs(["--trust", "--no-trust"]), UsageError);
	assert.throws(() => parseArgs(["--no-trust", "--trust"]), UsageError);
});

test("collects tool lists from comma-separated and repeated flags", () => {
	assert.deepEqual(parseArgs(["--tools", "read, grep", "--tools", "find"]).tools, ["read", "grep", "find"]);
	assert.deepEqual(parseArgs(["--tools", "+bash", "--tools", "-write"]).tools, ["+bash", "-write"]);
	assert.deepEqual(parseArgs(["--exclude-tools", "write", "--exclude-tools", "mcp__*"]).excludeTools, ["write", "mcp__*"]);
	assert.equal(parseArgs([]).tools, undefined);
	assert.equal(parseArgs([]).excludeTools, undefined);
});

test("rejects empty, mixed, and conflicting tool lists", () => {
	assert.throws(() => parseArgs(["--tools", " , "]), UsageError);
	assert.throws(() => parseArgs(["--tools", "read,+bash"]), UsageError);
	assert.throws(() => parseArgs(["--tools", "read", "--tools", "+bash"]), UsageError);
	assert.throws(() => parseArgs(["--read-only", "--tools", "read"]), UsageError);
	assert.equal(parseArgs(["--read-only", "--exclude-tools", "read"]).readOnly, true);
});

test("parses the MCP switch", () => {
	assert.equal(parseArgs([]).noMcp, false);
	assert.equal(parseArgs(["--no-mcp"]).noMcp, true);
});

test("rejects invalid arguments", () => {
	assert.throws(() => parseArgs(["--model"]), UsageError);
	assert.throws(() => parseArgs(["--thinking", "infinite"]), UsageError);
	assert.throws(() => parseArgs(["--unknown"]), UsageError);
	assert.throws(() => parseArgs(["--max-steps", "0"]), UsageError);
	assert.throws(() => parseArgs(["--max-steps", "1.5"]), UsageError);
	assert.throws(() => parseArgs(["--max-steps", "1001"]), UsageError);
	assert.throws(() => parseArgs(["--continue", "--no-session"]), UsageError);
	assert.throws(() => parseArgs(["--no-session", "--session-dir", "/tmp/sessions"]), UsageError);
	assert.throws(() => parseArgs(["--list-models", "hello"]), UsageError);
});

test("json without a prompt is accepted here and validated after stdin is read", () => {
	const options = parseArgs(["--json"]);
	assert.equal(options.json, true);
	assert.equal(options.prompt, undefined);
});

test("splits only the first slash in a model reference", () => {
	assert.deepEqual(parseModelReference("openrouter/anthropic/claude-sonnet"), {
		provider: "openrouter",
		id: "anthropic/claude-sonnet",
	});
	assert.throws(() => parseModelReference("missing-slash"), UsageError);
	assert.throws(() => parseModelReference("provider/"), UsageError);
});
