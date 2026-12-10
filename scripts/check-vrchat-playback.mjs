#!/usr/bin/env node
// Read-only HTTP checks; optional search allocates normal public protocol slots.
// Does not follow YouTube redirects, download media or modify the VRChat client.
const args = process.argv.slice(2);
if (args.includes("--help")) {
	console.log("Usage: node scripts/check-vrchat-playback.mjs <11-character-video-id> [--search <query>]");
	process.exit(0);
}
const [id, flag, query] = args;
if (!/^[A-Za-z0-9_-]{11}$/.test(id ?? "") ||
	(args.length !== 1 && !(args.length === 3 && flag === "--search" && query?.trim()))) {
	console.error("Supply an authorized test video ID, optionally --search followed by a query.");
	process.exit(2);
}
const base = "https://yts.foulfoxhacks.dev";
const checks = [];
const watch = (videoId) => "https://www.youtube.com/watch?v=" + videoId;
const headers = { "User-Agent": "BetterYTS-Diagnostic/1.0 UnityPlayer", Accept: "*/*" };
function assert(condition, message) {
	if (!condition) throw new Error(message);
}
async function get(path) {
	const response = await fetch(base + path, { headers, redirect: "manual", signal: AbortSignal.timeout(15000) });
	const status = response.status;
	return { response, status };
}
async function check(name, fn) {
	const start = Date.now();
	try {
		const evidence = await fn();
		checks.push({ name, status: "pass", ms: Date.now() - start, ...evidence });
	} catch (err) {
		checks.push({ name, status: "fail", ms: Date.now() - start, reason: err instanceof Error ? err.message : "unknown error" });
	}
}
await check("worker-liveness", async () => {
	const { response, status } = await get("/api/health");
	assert(status === 200, "HTTP " + status);
	const body = await response.json();
	assert(body.ok === true, "Worker liveness failed");
	return { http: status, version: body.version, build: body.build };
});
await check("pool-readiness", async () => {
	const { response, status } = await get("/api/health/vrchat");
	assert(status === 200, "HTTP " + status);
	const body = await response.json();
	assert(body.ok === true && body.protocol === 1 && body.checks?.pool === "ok", "Pool readiness failed");
	return { http: status, externalPlayback: body.checks.vrchatPlayback };
});
await check("protocol-info", async () => {
	const { response, status } = await get("/vrc/info");
	assert(status === 200, "HTTP " + status);
	const body = await response.json();
	assert(body.v === 1 && body.poolSize === 20000, "Unexpected baked URL protocol");
	return { http: status, protocol: body.v, poolSize: body.poolSize };
});
await check("stable-video-redirect", async () => {
	const { response, status } = await get("/v/" + id);
	assert(status === 302, "HTTP " + status);
	assert(response.headers.get("location") === watch(id), "Wrong redirect destination");
	return { http: status, destination: watch(id) };
});
await check("lucky-id-redirect", async () => {
	const { response, status } = await get("/lucky?q=" + encodeURIComponent("id:" + id));
	assert(status === 302, "HTTP " + status);
	assert(response.headers.get("location") === watch(id), "Wrong redirect destination");
	return { http: status };
});
if (query) {
	await check("fresh-search-and-slot", async () => {
		const { response, status } = await get("/vrc/search?q=" + encodeURIComponent(query));
		assert(status === 200, "HTTP " + status);
		const body = await response.json();
		assert(body.v === 1 && body.ok === true, "Search provider failed");
		assert(response.headers.get("cache-control")?.includes("no-store"), "Mutable slots are cacheable");
		const item = body.results?.[0];
		assert(item && /^[A-Za-z0-9_-]{11}$/.test(item.id) && Number.isInteger(item.slot) && item.slot >= 0 && item.slot < 20000, "No valid search result");
		const slot = await get("/vrc/p/" + item.slot);
		assert(slot.status === 302, "Slot HTTP " + slot.status);
		assert(slot.response.headers.get("location") === watch(item.id), "Slot points to a different video");
		assert(slot.response.headers.get("cache-control")?.includes("no-store"), "Slot redirect is cacheable");
		return { http: status, slotHttp: slot.status, slot: item.slot, videoId: item.id };
	});
} else {
	checks.push({ name: "fresh-search-and-slot", status: "not_checked" });
}
const ok = checks.every((c) => c.status !== "fail");
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), backendHttpPassed: ok, vrchatPlayback: "not_checked", checks }, null, 2));
process.exitCode = ok ? 0 : 1;
