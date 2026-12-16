// The sideload app's update manifest, built from the app repository's latest GitHub Release.
import assert from "node:assert/strict";
import { test } from "node:test";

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

test("app update: a failed download is asked for again", async () => {
	const gh = github();
	const failed = new Set<string>();
	const flaky = (async (url: string, init?: RequestInit) => {
		if (url !== RELEASES && !failed.has(url)) {
			failed.add(url);
			return new Response("busy", { status: 503 });
		}
		return gh(url, init);
	}) as typeof fetch;
	assert.equal((await manifest("https://x", flaky))?.versionCode, 1030);
	assert.equal(failed.size, 3);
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

test("app update: only successful GitHub answers are edge-cached", async () => {
	const seen: { url: string; init?: RequestInit }[] = [];
	await manifest("https://x", github({}, seen));
	for (const { url, init } of seen) {
		assert.deepEqual((init as { cf?: unknown } | undefined)?.cf, { cacheTtlByStatus: { "200-299": 600, "300-599": 0 } }, url);
	}
});
