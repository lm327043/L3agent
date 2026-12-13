import assert from "node:assert/strict";
import { test } from "node:test";
import { calculate, createCoreTools, getLocalTime } from "./tools.js";

test("calculate follows arithmetic precedence and supports all operators", () => {
	assert.equal(calculate("1 + 2 * 3"), "1 + 2 * 3 = 7");
	assert.equal(calculate("(1 + 2) * 3"), "(1 + 2) * 3 = 9");
	assert.equal(calculate("2 ** 3 ** 2"), "2 ** 3 ** 2 = 512");
	assert.equal(calculate("-2 ** 2"), "-2 ** 2 = -4");
	assert.equal(calculate("7 // 2"), "7 // 2 = 3");
	assert.equal(calculate("-7 // 2"), "-7 // 2 = -4");
	assert.equal(calculate("-7 % 2"), "-7 % 2 = 1");
	assert.equal(calculate("2 ** -2"), "2 ** -2 = 0.25");
});

test("calculate rejects code, malformed expressions, and unsafe arithmetic", () => {
	assert.throws(() => calculate("process.exit()"), /expected a number/);
	assert.throws(() => calculate("1 +"), /expected a number/);
	assert.throws(() => calculate("1 / 0"), /division by zero/);
	assert.throws(() => calculate("2 ** 65"), /too large/);
	assert.throws(() => calculate(`${"(".repeat(45)}1${")".repeat(45)}`), /nested too deeply/);
	assert.throws(() => calculate(""), /empty/);
});

test("getLocalTime includes ISO local time, timezone, and weekday", () => {
	const date = new Date(2026, 0, 5, 14, 30, 9);
	assert.match(getLocalTime(date), /^2026-01-05T14:30:09[+-]\d{2}:\d{2} \(Monday\)$/);
});

test("core custom tools expose calculate and get_time", () => {
	assert.deepEqual(createCoreTools().map((tool) => tool.name).sort(), ["calculate", "get_time"]);
});
