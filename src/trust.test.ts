import assert from "node:assert/strict";
import { test } from "node:test";
import { decideProjectTrust, trustNotice, type TrustStore } from "./trust.js";

function store(decision: boolean | null): TrustStore {
	return { get: () => decision };
}

test("an explicit override wins over the store and the setting", () => {
	const base = { cwd: "/repo", hasProjectResources: true, store: store(null), defaultTrust: "never" as const };
	assert.deepEqual(decideProjectTrust({ ...base, override: true }), { trusted: true, skippedProjectResources: false });
	assert.deepEqual(decideProjectTrust({ ...base, override: false }), { trusted: false, skippedProjectResources: true });
});

test("an override also applies to projects without gated resources", () => {
	const decision = decideProjectTrust({ cwd: "/repo", hasProjectResources: false, store: store(null), override: false });
	assert.deepEqual(decision, { trusted: false, skippedProjectResources: false });
});

test("projects without gated resources stay trusted unless the store says otherwise", () => {
	const base = { cwd: "/repo", hasProjectResources: false };
	assert.deepEqual(decideProjectTrust({ ...base, store: store(null) }), { trusted: true, skippedProjectResources: false });
	assert.deepEqual(decideProjectTrust({ ...base, store: store(false) }), { trusted: false, skippedProjectResources: false });
});

test("a stored decision wins over the default setting", () => {
	const base = { cwd: "/repo", hasProjectResources: true, defaultTrust: "never" as const };
	assert.deepEqual(decideProjectTrust({ ...base, store: store(true) }), { trusted: true, skippedProjectResources: false });
	assert.deepEqual(
		decideProjectTrust({ cwd: "/repo", hasProjectResources: true, defaultTrust: "always", store: store(false) }),
		{ trusted: false, skippedProjectResources: true },
	);
});

test("an undecided project fails closed unless the setting says always", () => {
	const base = { cwd: "/repo", hasProjectResources: true, store: store(null) };
	assert.deepEqual(decideProjectTrust({ ...base }), { trusted: false, skippedProjectResources: true });
	assert.deepEqual(decideProjectTrust({ ...base, defaultTrust: "ask" }), { trusted: false, skippedProjectResources: true });
	assert.deepEqual(decideProjectTrust({ ...base, defaultTrust: "never" }), { trusted: false, skippedProjectResources: true });
	assert.deepEqual(decideProjectTrust({ ...base, defaultTrust: "always" }), { trusted: true, skippedProjectResources: false });
});

test("the notice names the project and the way out", () => {
	const notice = trustNotice("/repo");
	assert.match(notice, /\/repo/);
	assert.match(notice, /--trust/);
});
