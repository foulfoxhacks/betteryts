#!/usr/bin/env node
// Read-only HTTP checks; optional search allocates normal public protocol slots.
// Does not follow YouTube redirects, download media or modify the VRChat client.
import { requireCapacity, requireNoStore, requireSlot, requireSheet } from "./vrchat-diagnostic-contract.mjs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
	console.log("Usage: node scripts/check-vrchat-playback.mjs <11-character-video-id> [--search <query>] [--expect-build <sha>]");
	process.exit(0);
}
const [id, ...options] = args;
let query, expectedBuild;
for (let i = 0; i < options.length; i += 2) {
	const [flag, value] = options.slice(i, i + 2);
	if (flag === "--search" && value?.trim() && query === undefined) query = value;
	else if (flag === "--expect-build" && /^[a-f0-9]{7,40}\+?$/.test(value ?? "") && expectedBuild === undefined) expectedBuild = value;
	else {
		console.error("Invalid or repeated diagnostic option: " + flag);
		process.exit(2);
	}
}
if (!/^[A-Za-z0-9_-]{11}$/.test(id ?? "")) {
	console.error("Supply an authorized test video ID.");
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
	if (expectedBuild) assert(body.build === expectedBuild, "Expected build " + expectedBuild + ", got " + body.build);
	return { http: status, version: body.version, build: body.build };
});
await check("pool-readiness", async () => {
	const { response, status } = await get("/api/health/vrchat");
	assert(status === 200, "HTTP " + status);
	const body = await response.json();
	assert(body.ok === true && body.protocol === 1 && body.checks?.pool === "ok", "Pool readiness failed");
	return { http: status, externalPlayback: body.checks.vrchatPlayback };
});
await check("pool-capacity", async () => {
	const { response, status } = await get("/api/health/vrchat/pool");
	assert(status === 200, "HTTP " + status);
	requireNoStore(response);
	return { http: status, ...requireCapacity(await response.json()) };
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
	let searchPage;
	await check("fresh-search-and-slot", async () => {
		const { response, status } = await get("/vrc/search?q=" + encodeURIComponent(query));
		assert(status === 200, "HTTP " + status);
		const body = await response.json();
		assert(body.v === 1 && body.ok === true, "Search provider failed");
		requireNoStore(response);
		const item = body.results?.[0];
		assert(item && /^[A-Za-z0-9_-]{11}$/.test(item.id) && Number.isInteger(item.slot) && item.slot >= 0 && item.slot < 20000, "No valid search result");
		const slot = await get("/vrc/p/" + item.slot);
		assert(slot.status === 302, "Slot HTTP " + slot.status);
		assert(slot.response.headers.get("location") === watch(item.id), "Slot points to a different video");
		requireNoStore(slot.response);
		searchPage = body;
		return { http: status, slotHttp: slot.status, slot: item.slot, videoId: item.id };
	});
	if (searchPage) {
		await check("thumbnail-sheet", async () => {
			const slot = requireSlot(searchPage.sheet?.slot);
			const image = await get("/vrc/p/" + slot);
			return { http: image.status, bytes: await requireSheet(image.response) };
		});
		if (searchPage.next !== null && searchPage.next !== undefined) {
			await check("next-page", async () => {
				const slot = requireSlot(searchPage.next);
				const { response, status } = await get("/vrc/p/" + slot);
				assert(status === 200, "HTTP " + status);
				requireNoStore(response);
				const page = await response.json();
				assert(page.v === 1 && page.ok === true && Array.isArray(page.results), "Invalid next page");
				assert(page.results.length <= 12 && page.count === page.results.length, "Invalid result count");
				for (const item of page.results) {
					assert(/^[A-Za-z0-9_-]{11}$/.test(item.id), "Invalid video ID");
					requireSlot(item.slot);
				}
				return { http: status, count: page.count };
			});
		} else checks.push({ name: "next-page", status: "not_checked", reason: "No continuation returned" });
	} else {
		checks.push({ name: "thumbnail-sheet", status: "not_checked", reason: "Search failed" });
		checks.push({ name: "next-page", status: "not_checked", reason: "Search failed" });
	}
} else {
	for (const name of ["fresh-search-and-slot", "thumbnail-sheet", "next-page"]) checks.push({ name, status: "not_checked" });
}
const ok = checks.every((c) => c.status !== "fail");
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), backendHttpPassed: ok, vrchatPlayback: "not_checked", checks }, null, 2));
process.exitCode = ok ? 0 : 1;
