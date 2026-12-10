import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDeploymentReady } from "../scripts/check-deploy-ready.mjs";

function fixture(overrides: Record<string, string | Error> = {}) {
	const results: Record<string, string | Error> = {
		"branch --show-current": "main",
		"status --porcelain --untracked-files=normal": "",
		"fetch --no-tags origin main": "",
		"rev-parse HEAD": "latest",
		"rev-parse FETCH_HEAD": "latest",
		...overrides,
	};
	const calls: string[] = [];
	const git = (...args: string[]) => {
		const key = args.join(" ");
		calls.push(key);
		const result = results[key];
		if (result instanceof Error) throw result;
		assert.notEqual(result, undefined);
		return result as string;
	};
	return { calls, git };
}

test("deploy guard: clean main must match freshly fetched remote main", () => {
	const f = fixture();
	assert.equal(assertDeploymentReady(f.git), "latest");
	assert.ok(f.calls.includes("fetch --no-tags origin main"));
});

test("deploy guard: reject stale or divergent commits", () => {
	assert.throws(() => assertDeploymentReady(fixture({ "rev-parse HEAD": "older" }).git), /differs from remote main/);
});

test("deploy guard: reject test branch and dirty working tree", () => {
	assert.throws(() => assertDeploymentReady(fixture({ "branch --show-current": "test" }).git), /main branch/);
	assert.throws(() => assertDeploymentReady(fixture({ "status --porcelain --untracked-files=normal": " M package.json" }).git), /not clean/);
});

test("deploy guard: failed remote fetch fails closed", () => {
	assert.throws(() => assertDeploymentReady(fixture({ "fetch --no-tags origin main": new Error("offline") }).git), /offline/);
});
