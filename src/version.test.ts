import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { VERSION } from "./version.js";

test("version stays in sync with package.json", () => {
	const manifest: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const { version } = manifest as { version?: unknown };
	assert.equal(VERSION, version);
});
