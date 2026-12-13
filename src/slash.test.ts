import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSlashCommand, type SlashCapabilities } from "./slash.js";

const capabilities: SlashCapabilities = {
	skills: ["remotion-create", "find-skills"],
	templates: ["review"],
	commands: ["mcp"],
};

test("skill commands resolve only for installed skills", () => {
	assert.deepEqual(resolveSlashCommand("/skill:remotion-create make a video", capabilities), {
		kind: "forward",
		target: { kind: "skill", name: "remotion-create" },
	});
	assert.deepEqual(resolveSlashCommand("/skill:missing", capabilities), { kind: "unknown", name: "skill:missing" });
});

test("prompt templates and extension commands resolve by name", () => {
	assert.deepEqual(resolveSlashCommand("/review src/session.ts", capabilities), {
		kind: "forward",
		target: { kind: "template", name: "review" },
	});
	assert.deepEqual(resolveSlashCommand("/mcp", capabilities), {
		kind: "forward",
		target: { kind: "command", name: "mcp" },
	});
});

test("templates win over extension commands with the same name", () => {
	const shadowed: SlashCapabilities = { skills: [], templates: ["mcp"], commands: ["mcp"] };
	assert.deepEqual(resolveSlashCommand("/mcp", shadowed), {
		kind: "forward",
		target: { kind: "template", name: "mcp" },
	});
});

test("unregistered and non-slash input stays unknown", () => {
	assert.deepEqual(resolveSlashCommand("/resume", capabilities), { kind: "unknown", name: "resume" });
	assert.deepEqual(resolveSlashCommand("plain prompt", capabilities), { kind: "unknown", name: "plain prompt" });
});

test("names are read up to the first whitespace and trimmed", () => {
	assert.deepEqual(resolveSlashCommand("  /mcp   server list ", capabilities), {
		kind: "forward",
		target: { kind: "command", name: "mcp" },
	});
	assert.deepEqual(resolveSlashCommand("/skill:find-skills", capabilities), {
		kind: "forward",
		target: { kind: "skill", name: "find-skills" },
	});
});
