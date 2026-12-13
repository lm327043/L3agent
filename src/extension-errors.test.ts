import assert from "node:assert/strict";
import { test } from "node:test";
import { findMissingExtensionDependencies, formatExtensionErrors } from "./extension-errors.js";

test("no extension failures produce no output", () => {
	assert.deepEqual(formatExtensionErrors([]), []);
	assert.deepEqual(formatExtensionErrors(undefined), []);
});

test("each failed extension reports its path and error", () => {
	const messages = formatExtensionErrors([
		{ path: "/tmp/agent/extensions/broken.ts", error: "Cannot find module 'typebox'" },
		{ path: "/tmp/agent/extensions/other.ts", error: "Extension does not export a valid factory function" },
	]);
	assert.deepEqual(messages, [
		"Extension failed to load: /tmp/agent/extensions/broken.ts\n  Cannot find module 'typebox'",
		"Extension failed to load: /tmp/agent/extensions/other.ts\n  Extension does not export a valid factory function",
	]);
});

test("resolvable extension runtime packages report nothing missing", () => {
	assert.deepEqual(findMissingExtensionDependencies(() => "file:///resolved"), []);
});

test("unresolvable extension runtime packages are listed in order", () => {
	const resolve = (specifier: string): string => {
		if (specifier === "jiti" || specifier === "typebox/value") throw new Error("Cannot find package");
		return "file:///resolved";
	};
	assert.deepEqual(findMissingExtensionDependencies(resolve), ["jiti", "typebox/value"]);
});
