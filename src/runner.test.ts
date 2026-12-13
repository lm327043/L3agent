import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { StepBudget } from "./runner.js";

const turnStart = { type: "turn_start" } as AgentSessionEvent;
const otherEvent = { type: "agent_start" } as AgentSessionEvent;

test("step budget permits the configured number of model turns", () => {
	const budget = new StepBudget(2);
	assert.equal(budget.observe(turnStart), false);
	assert.equal(budget.observe(otherEvent), false);
	assert.equal(budget.observe(turnStart), false);
	assert.equal(budget.wasExceeded, false);
	assert.equal(budget.observe(turnStart), true);
	assert.equal(budget.wasExceeded, true);
	assert.equal(budget.observe(turnStart), false, "does not request repeated aborts");
});

test("step budget resets independently for each prompt", () => {
	const budget = new StepBudget(1);
	budget.observe(turnStart);
	budget.observe(turnStart);
	assert.equal(budget.wasExceeded, true);
	budget.reset();
	assert.equal(budget.wasExceeded, false);
	assert.equal(budget.observe(turnStart), false);
});
