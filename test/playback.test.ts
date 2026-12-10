import assert from "node:assert/strict";
import { test } from "node:test";
import { createIframeApiLoader, iframeError } from "../web/playback.js";

function fixture(timeout = 1000) {
	const win: { YT?: { Player: object }; onYouTubeIframeAPIReady?: () => void } = {};
	const scripts: { src: string; async: boolean; onerror: null | (() => void); removed: boolean; remove(): void }[] = [];
	const doc = {
		createElement: () => ({ src: "", async: false, onerror: null, removed: false, remove() { this.removed = true; } }),
		head: { append: (script: typeof scripts[number]) => scripts.push(script) },
	};
	return { win, scripts, load: createIframeApiLoader(win, doc, timeout) };
}

test("iframe errors: permanent errors do not retry; transient failures permit explicit retry", () => {
	for (const code of [2, 100, 101, 150, 153]) assert.equal(iframeError(code).retry, false);
	assert.equal(iframeError(5).retry, true);
	assert.equal(iframeError(999).retry, true);
	assert.match(iframeError(153).message, /identify/);
});

test("iframe API: concurrent consumers share one load and ready clears timeout", async () => {
	const { win, scripts, load } = fixture();
	const first = load();
	assert.equal(load(), first);
	assert.equal(scripts.length, 1);
	win.YT = { Player: {} };
	win.onYouTubeIframeAPIReady!();
	await first;
	await load();
	assert.equal(scripts.length, 1);
	assert.equal(scripts[0].removed, false);
});

test("iframe API: script error permits a clean subsequent retry", async () => {
	const { win, scripts, load } = fixture();
	const first = load();
	const rejected = assert.rejects(first, /Couldn't load/);
	scripts[0].onerror!();
	await rejected;
	assert.equal(scripts[0].removed, true);
	const retry = load();
	assert.equal(scripts.length, 2);
	win.YT = { Player: {} };
	win.onYouTubeIframeAPIReady!();
	await retry;
});

test("iframe API: silent startup is bounded and late callback cannot settle a new attempt", async () => {
	const { win, scripts, load } = fixture(10);
	const first = load();
	const stale = win.onYouTubeIframeAPIReady!;
	await assert.rejects(first, /timed out/);
	assert.equal(scripts[0].removed, true);
	const retry = load();
	stale();
	win.YT = { Player: {} };
	win.onYouTubeIframeAPIReady!();
	await retry;
	assert.equal(scripts.length, 2);
});
