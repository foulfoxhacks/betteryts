import assert from "node:assert/strict";
import { test } from "node:test";
import { providerRequest, UpstreamError, search, videoDetails } from "../src/lib/innertube.ts";

test("provider deadline aborts a stalled request and reports 504", async () => {
	let signal: AbortSignal | undefined;
	await assert.rejects(providerRequest("test", (s) => {
		signal = s;
		return new Promise<never>(() => {});
	}, 10), (err: unknown) => err instanceof UpstreamError && err.status === 504);
	assert.equal(signal?.aborted, true);
});

test("provider deadline preserves success and ordinary failures", async () => {
	assert.equal(await providerRequest("test", async () => "ok", 100), "ok");
	await assert.rejects(providerRequest("test", async () => { throw new TypeError("network down"); }, 100), /network down/);
});

test("provider timeout is not retried as HTML search or mislabeled missing metadata", async () => {
	const original = globalThis.fetch;
	let calls = 0;
	const opts = { hl: "en", gl: "US", clientVersion: "test" };
	globalThis.fetch = (async () => {
		calls++;
		throw new UpstreamError("YouTube timed out", 504);
	}) as typeof fetch;
	try {
		await assert.rejects(search("test", {}, opts), (err: unknown) => err instanceof UpstreamError && err.status === 504);
		assert.equal(calls, 1);
		await assert.rejects(videoDetails("dQw4w9WgXcQ", opts), (err: unknown) => err instanceof UpstreamError && err.status === 504);
		assert.equal(calls, 3);
	} finally {
		globalThis.fetch = original;
	}
});
