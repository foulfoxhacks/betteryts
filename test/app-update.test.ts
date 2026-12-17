// The sideload app's update manifest, built from the app repository's latest GitHub Release.
import assert from "node:assert/strict";
import { test } from "node:test";

import { AppRelease, CHECK_MS, RETRY_MS } from "../src/lib/app-release.ts";
import { doState, fakeClock } from "./support/do.ts";
import { APK_PATH, apkResponse, DOWNLOAD, isApkPath, manifest, PACKAGE, RELEASES, SIGNER_SHA256 } from "../src/lib/app-update.ts";

const SHA = "a".repeat(64);
const TAG = "https://github.com/foulfoxhacks/betteryts-music/releases/download/v0.10.0-build.30";
type Opts = { sums?: string; info?: string; apk?: boolean; api?: boolean };
function github(o: Opts = {}, seen: { url: string; init?: RequestInit }[] = []) {
	return (async (url: string, init?: RequestInit) => {
		seen.push({ url, init });
		if (url === RELEASES) return o.api === false ? new Response("rate limited", { status: 403 }) : Response.json({ body: "What's new\r\n\r\n\r\n- Sync", published_at: "2026-11-28T00:00:00Z" });
		// The default BUILD-INFO names build 30, so its files come from that release, not "latest".
		const base = o.info === undefined ? TAG : DOWNLOAD;
		if (url === `${base}/SHA256SUMS.txt`) return new Response(o.sums ?? `${SHA}  app-sideload-release.apk\nffff  other.aab\n`);
		if (url === `${DOWNLOAD}/BUILD-INFO.txt`) return o.info === "" ? new Response("missing", { status: 404 }) : new Response(o.info ?? "Version: 0.10.0\nVersionCode: 1030\nBuild: 30\n");
		if (url === `${base}/app-sideload-release.apk`) return o.apk === false ? new Response("missing", { status: 404 }) : new Response(null, { headers: { "Content-Length": "15000000" } });
		return new Response("missing", { status: 404 });
	}) as typeof fetch;
}

test("app update: manifest from the latest release", async () => {
	const m = await manifest("https://yts.foulfoxhacks.dev", github());
	assert.deepEqual(m, {
		packageName: PACKAGE,
		versionCode: 1030,
		versionName: "0.10.0",
		notes: "What's new\n\n- Sync",
		released: "2026-11-28T00:00:00Z",
		signerSha256: SIGNER_SHA256,
		apk: { url: "https://yts.foulfoxhacks.dev/app/BetterYTS-Music-0.10.0-build.30.apk", size: 15_000_000, sha256: SHA },
	});
});

test("app update: works when GitHub's API is rate-limited (download links only)", async () => {
	const m = await manifest("https://x", github({ api: false }));
	assert.equal(m?.versionCode, 1030);
	assert.equal(m?.notes, "BetterYTS Music 0.10.0");
	assert.equal(m?.released, null);
});

test("app update: no manifest when a release lacks what the updater checks", async () => {
	assert.equal(await manifest("https://x", github({ info: "" })), null, "no BUILD-INFO (no versionCode)");
	assert.equal(await manifest("https://x", github({ sums: "nothing useful" })), null, "no hash for the APK");
	assert.equal(await manifest("https://x", github({ info: "Version: 0.10.0\n" })), null, "older releases without VersionCode");
	assert.equal(await manifest("https://x", github({ apk: false })), null, "no sideload APK");
});

test("app update: an unchanged release takes one request", async () => {
	const known = (await manifest("", github()))!;
	const seen: { url: string }[] = [];
	assert.equal(await manifest("", github({}, seen), known), known);
	assert.deepEqual(seen.map((s) => s.url), [`${DOWNLOAD}/BUILD-INFO.txt`]);
	const noNotes = { ...known, released: null };
	assert.ok((await manifest("", github(), noNotes))?.released, "notes that were missing are asked for again");
});

test("app update: one object checks on a timer, retries soon after a refusal and keeps the last good manifest", async () => {
	const clock = fakeClock();
	const realFetch = globalThis.fetch;
	const state = doState();
	const release = new AppRelease(state as never, {} as never);
	let calls = 0;
	const use = (f: typeof fetch) => (globalThis.fetch = ((...a: Parameters<typeof fetch>) => (calls++, f(...a))) as typeof fetch);
	const busy = (async () => new Response("slow down", { status: 429 })) as typeof fetch;
	try {
		use(busy);
		assert.deepEqual(await release.latestApp(), { manifest: null, miss: "sums:429 info:429 apk:-429" });
		assert.equal(state.storage.alarmAt, Date.now() + RETRY_MS);
		calls = 0;
		await release.latestApp();
		assert.equal(calls, 0, "requests don't pile onto a refusal");

		clock.advance(RETRY_MS);
		use(github());
		await release.alarm();
		assert.equal((await release.latestApp()).manifest?.versionCode, 1030);
		assert.equal(state.storage.alarmAt, Date.now() + CHECK_MS);

		clock.advance(CHECK_MS);
		use(busy);
		await release.alarm();
		const kept = await release.latestApp();
		assert.equal(kept.manifest?.versionCode, 1030);
		assert.match(kept.miss, /info:429/);

		clock.advance(3 * CHECK_MS);
		use(github());
		calls = 0;
		const both = await Promise.all([release.latestApp(), release.latestApp()]);
		assert.equal(calls, 1, "a missed alarm is made up for, once");
		assert.equal(both[1].miss, "");
	} finally {
		globalThis.fetch = realFetch;
		clock.restore();
	}
});

test("app update: the manifest's APK link is pinned to its own release", async () => {
	const asked: string[] = [];
	const gh = (async (url: string) => (asked.push(url), new Response("apk"))) as typeof fetch;
	await apkResponse("/app/BetterYTS-Music-0.10.0-build.30.apk", gh);
	await apkResponse(APK_PATH, gh);
	assert.deepEqual(asked, ["https://github.com/foulfoxhacks/betteryts-music/releases/download/v0.10.0-build.30/app-sideload-release.apk", `${DOWNLOAD}/app-sideload-release.apk`]);
	for (const bad of ["/app/BetterYTS-Music-0.9.3.apk", "/app/BetterYTS-Music-../x-build.1.apk", "/app/other.apk"]) assert.equal(isApkPath(bad), false, bad);
	const noBuild = await manifest("https://x", github({ info: "Version: 0.10.0\nVersionCode: 1030\n" }));
	assert.equal((noBuild?.apk as { url: string }).url, `https://x${APK_PATH}`);
});
