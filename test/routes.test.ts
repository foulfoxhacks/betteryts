// The Worker's router, loaded for real (test/support stubs the Workers runtime). Upstream calls go
// to a fake fetch, so these check input validation, redirects, error handling and the VRChat pool.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { env } from "cloudflare:workers";
import { namespace, fakeClock } from "./support/do.ts";
import { redactUrl } from "../src/lib/http.ts";
import { VrcPool } from "../src/vrc/pool.ts";
import { VrcLinks } from "../src/vrc/links.ts";
import { AppRelease } from "../src/lib/app-release.ts";
import { SyncVault } from "../src/sync/vault.ts";
import { POOL_SIZE } from "../src/vrc/protocol.ts";

Object.assign(env as object, {
	DEFAULT_HL: "en",
	DEFAULT_GL: "US",
	YT_CLIENT_VERSION: "2.20251114.01.00",
	SPOTIFY_CLIENT_ID: "783ca1075f974251a85c57c275adc49e",
	TIKTOK_MODE: "sandbox",
	VRC_POOL: namespace(VrcPool),
	VRC_LINKS: namespace(VrcLinks),
	SYNC: namespace(SyncVault),
	ASSETS: { fetch: async () => new Response("<!doctype html><title>BetterYTS</title>", { headers: { "Content-Type": "text/html" } }) },
});
const worker = (await import("../src/index.ts")).default;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const realFetch = globalThis.fetch;
let upstream: (url: string) => Response | Promise<Response> = () => {
	throw new Error("unexpected upstream call");
};
globalThis.fetch = (async (input: RequestInfo | URL) => upstream(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)) as typeof fetch;
afterEach(() => {
	upstream = () => {
		throw new Error("unexpected upstream call");
	};
});
process.on("exit", () => (globalThis.fetch = realFetch));

const call = (path: string, init: RequestInit = {}) => worker.fetch!(new Request(`https://yts.foulfoxhacks.dev${path}`, init) as never, env as never, ctx);

test("routes: health, index and OpenAPI", async () => {
	const h = await call("/api/health");
	assert.equal(h.status, 200);
	assert.equal(((await h.json()) as { ok: boolean }).ok, true);
	assert.ok(h.headers.get("Strict-Transport-Security"), "HSTS on every response");
	const spec = (await (await call("/api/openapi.json")).json()) as { openapi: string; paths: object };
	assert.match(spec.openapi, /^3\.1/);
	const cfg = (await (await call("/api/auth/config")).json()) as { spotify: boolean; google: boolean };
	assert.equal(cfg.spotify, true);
	assert.equal(cfg.google, false, "no Google secrets in this env");
});

test("routes: malformed input is rejected before any upstream call", async () => {
	assert.equal((await call("/api/video/not-an-id")).status, 400);
	assert.equal((await call("/api/video/abc")).status, 400);
	assert.equal((await call("/api/segments/%3Cscript%3E")).status, 400);
	assert.equal((await call("/api/search")).status, 400, "missing q");
	assert.equal((await call(`/api/search?q=x&page=${"a".repeat(5000)}`)).status, 400, "oversized page token");
	assert.equal((await call("/api/playlist/!!")).status, 400);
	assert.equal((await call("/api/channel/nope")).status, 400);
	assert.equal((await call("/api/branding?ids=bad,worse")).status, 400);
	assert.equal((await call("/api/rooms/zz")).status, 404);
	assert.equal((await call("/api/nope")).status, 404);
	assert.equal((await call("/api/health", { method: "DELETE" })).status, 405);
	assert.equal((await call("/vrc/p/99999999")).status, 404, "slot out of range");
	assert.equal((await call(`/vrc/p/${POOL_SIZE}`)).status, 404);
});

test("routes: video redirects never leave YouTube's domains", async () => {
	const r = await call("/v/dQw4w9WgXcQ?to=https://evil.example");
	assert.equal(r.status, 302);
	assert.equal(r.headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "unknown targets fall back to watch");
	assert.equal((await call("/v/dQw4w9WgXcQ?to=embed")).headers.get("Location"), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
	assert.equal((await call("/watch?v=dQw4w9WgXcQ&to=music")).headers.get("Location"), "https://music.youtube.com/watch?v=dQw4w9WgXcQ");
	// A video link pasted as the "search" goes straight there, without searching.
	assert.equal((await call("/search?q=https://youtu.be/dQw4w9WgXcQ")).headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
});

test("routes: OAuth callbacks only forward well-formed values to fixed destinations", async () => {
	const g = await call("/auth/spotify/callback?state=web_abcdefghijklmnopqrstuvwx&code=AQB-code_1234567890&redirect=https://evil.example");
	assert.equal(g.status, 302);
	const loc = g.headers.get("Location") ?? "";
	assert.ok(loc.startsWith("https://yts.foulfoxhacks.dev/?link=spotify&"), loc);
	assert.ok(!loc.includes("evil"));
	assert.equal(g.headers.get("Cache-Control"), "no-store");
	const app = (await call("/auth/spotify/callback?state=appstate1234567890ab&code=<x>")).headers.get("Location") ?? "";
	assert.ok(app.startsWith("betterytsmusic://oauth/spotify?"), app);
	assert.match(app, /error=invalid_response/, "a malformed code isn't passed on");
	assert.equal((await call("/auth/spotify/start?state=short&code_challenge=x")).status, 400);
	assert.equal((await call("/auth/google/start?state=abcdefghijklmnop&code_challenge=x")).status, 503, "Google off without secrets");
});

test("routes: upstream failures are errors, not empty results", async () => {
	upstream = () => new Response("Service Unavailable", { status: 503 });
	const r = await call("/api/search?q=lofi");
	assert.ok(r.status >= 500, `got ${r.status}`);
	const err = (await r.json()) as { error?: { message: string }; results?: unknown };
	assert.ok(err.error?.message, "has an error message");
	assert.equal(err.results, undefined);

	upstream = () => {
		throw new TypeError("network down");
	};
	const v = await call("/vrc/search?q=lofi");
	assert.equal(v.status, 200, "VRChat always gets readable JSON");
	const body = (await v.json()) as { ok: boolean; error?: string };
	assert.equal(body.ok, false);
	assert.ok(body.error);

	const lucky = await call("/lofi%20hip%20hop", { headers: { "User-Agent": "VRChat/2026 UnityPlayer" } });
	assert.ok(lucky.status >= 500, "the redirect shortcut reports the failure too");
	assert.equal(lucky.headers.get("Location"), null);
});

test("routes: reserved paths are never treated as searches", async () => {
	upstream = () => {
		throw new Error("should not search");
	};
	for (const p of ["/api", "/vrc/unknown", "/privacy.html", "/favicon.ico", "/inworld", "/link"]) {
		const r = await call(p);
		assert.notEqual(r.status, 502, p);
	}
	assert.equal((await call("/inworld/youtube/auth?code=k7qx m2pa")).headers.get("Location"), "/?view=link&service=youtube&code=K7QX-M2PA");
});

test("routes: TikTok linking page says when it's in testing, and has a strict CSP", async () => {
	const r = await call("/inworld/tiktok");
	assert.equal(r.status, 200);
	const csp = r.headers.get("Content-Security-Policy") ?? "";
	assert.match(csp, /default-src 'none'/);
	// Chrome applies form-action to the redirect after a form post: /tt/start → TikTok's consent page.
	assert.match(csp, /form-action 'self' https:\/\/www\.tiktok\.com;/);
	assert.doesNotMatch(csp, /script-src/, "no scripts at all");
	const page = await r.text();
	// Without the sandbox secret it's "not set up"; with it, the testing note shows.
	assert.match(page, /isn't set up|Testing:/);
	(env as Record<string, unknown>).TIKTOK_SANDBOX_CLIENT_KEY = "sbkey";
	(env as Record<string, unknown>).TIKTOK_SANDBOX_CLIENT_SECRET = "sbsecret";
	try {
		const t = await (await call("/inworld/tiktok")).text();
		assert.match(t, /Testing:/);
		assert.doesNotMatch(t, /sbsecret/, "the secret never reaches a page");
	} finally {
		delete (env as Record<string, unknown>).TIKTOK_SANDBOX_CLIENT_KEY;
		delete (env as Record<string, unknown>).TIKTOK_SANDBOX_CLIENT_SECRET;
	}
});

test("pool: dedupes, wraps around the ring and never caches video redirects", async () => {
	const clock = fakeClock();
	try {
		const pool = namespace(VrcPool).getByName("p");
		const [a, b] = pool.assign([
			{ kind: "video", key: "v:aaaaaaaaaaa", payload: "aaaaaaaaaaa" },
			{ kind: "video", key: "v:bbbbbbbbbbb", payload: "bbbbbbbbbbb" },
		]);
		assert.deepEqual([a, b], [0, 1], "empty slots fill in order");
		clock.advance(1000);
		assert.deepEqual(pool.assign([{ kind: "video", key: "v:aaaaaaaaaaa", payload: "aaaaaaaaaaa" }]), [0], "same key, same slot");
		clock.advance(1000);
		const many = pool.assign(Array.from({ length: POOL_SIZE - 1 }, (_, i) => ({ kind: "video" as const, key: `v:${i}`, payload: String(i) })));
		assert.equal(many[POOL_SIZE - 3], POOL_SIZE - 1, "fills the rest of the empty slots first");
		assert.equal(many.at(-1), 1, "full: reuses the least recently handed-out slot (b), not a's refreshed slot 0");
		assert.equal(pool.lookup(0)?.key, "v:aaaaaaaaaaa", "a search just returned slot 0, so it survives");
		assert.equal(pool.stats().used, POOL_SIZE);
		assert.equal(pool.capacity().lifetimeSeconds, 1, "full: age of the least recently used slot (a's slot 0, refreshed 1 s ago)");
		// Slot 1 (v:19998) and slots 2… (the big batch) are now the least recent. A player loads slot 1
		// and a search returns slot 0 again more than a minute later: both are marked as just used.
		clock.advance(61_000);
		assert.deepEqual(pool.assign([{ kind: "video", key: "v:aaaaaaaaaaa", payload: "aaaaaaaaaaa" }]), [0]);
		pool.touch(1);
		const next = pool.assign([
			{ kind: "video", key: "v:new", payload: "new" },
			{ kind: "video", key: "v:1", payload: "1" },
		]);
		assert.deepEqual(next, [2, 3], "reuses slot 2: not 0 or 1 (just used), not 3 (this batch needs v:1 there)");
		assert.equal(pool.lookup(1)?.key, `v:${POOL_SIZE - 2}`, "the slot a player loaded still plays its video");
		assert.equal(pool.lookup(2)?.key, "v:new");
		assert.equal(pool.lookup(3)?.key, "v:1");
		// Loads within a minute don't write again (keeps hot slots cheap).
		const at = pool.lookup(1)?.at;
		clock.advance(30_000);
		pool.touch(1);
		assert.equal(pool.lookup(1)?.at, at);
	} finally {
		clock.restore();
	}

	const live = (env as unknown as { VRC_POOL: { getByName(n: string): VrcPool } }).VRC_POOL.getByName("pool-v1");
	const [slot] = live.assign([{ kind: "video", key: "v:dQw4w9WgXcQ", payload: "dQw4w9WgXcQ" }]);
	const r = await call(`/vrc/p/${slot}`);
	assert.equal(r.status, 302);
	assert.equal(r.headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.equal(r.headers.get("Cache-Control"), "no-store", "a reused slot must not replay a cached video");
	assert.equal((await call("/vrc/p/19999")).status, 404, "empty slot: a clear message, not a crash");
	const [invalid] = live.assign([{ kind: "video", key: "v:malformed", payload: "bad&list=other" }]);
	const bad = await call(`/vrc/p/${invalid}`);
	assert.equal(bad.status, 404);
	assert.equal(bad.headers.get("Location"), null);
	assert.equal(bad.headers.get("Cache-Control"), "no-store");

});

test("vrc pool: a slot load survives the pool resetting mid-call (every deploy does this)", async () => {
	const real = (env as unknown as { VRC_POOL: { getByName(n: string): VrcPool } }).VRC_POOL;
	const live = real.getByName("pool-v1");
	const [slot] = live.assign([{ kind: "video", key: "v:dQw4w9WgXcQ", payload: "dQw4w9WgXcQ" }]);
	let failures = 0;
	let calls = 0;
	let error: Error = new Error("Durable Object reset because its code was updated.");
	// A stub whose next `failures` lookups throw, like a Durable Object going away under a request.
	const flaky = {
		lookup(n: number) {
			calls++;
			if (failures-- > 0) throw error;
			return live.lookup(n);
		},
		touch: (n: number) => live.touch(n),
	};
	Object.assign(env as object, { VRC_POOL: { getByName: () => flaky } });
	try {
		failures = 1;
		const r = await call(`/vrc/p/${slot}`);
		assert.equal(r.status, 302, "one failed call is retried");
		assert.equal(r.headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		assert.equal(calls, 2);

		calls = 0;
		failures = 5;
		assert.equal((await call(`/vrc/p/${slot}`)).status, 502, "a pool that stays down is an error, not a loop");
		assert.equal(calls, 2);

		calls = 0;
		failures = 5;
		error = Object.assign(new Error("overloaded"), { overloaded: true });
		assert.equal((await call(`/vrc/p/${slot}`)).status, 502);
		assert.equal(calls, 1, "an overloaded pool isn't retried");
	} finally {
		Object.assign(env as object, { VRC_POOL: real });
	}
});

test("logging: redactUrl hides codes, OAuth values and saved-library keys", () => {
	assert.equal(redactUrl("https://x.dev/vrc/l/1234"), "https://x.dev/vrc/l/%E2%80%A6");
	assert.equal(redactUrl("https://x.dev/vrc/k/42?x=1"), "https://x.dev/vrc/k/%E2%80%A6?x=1");
	const r = redactUrl("https://x.dev/auth/spotify/callback?code=SECRET&state=web_abc&q=lofi");
	assert.ok(!r.includes("SECRET") && !r.includes("web_abc"), r);
	assert.match(r, /q=lofi/, "harmless values stay for debugging");
	assert.ok(!redactUrl("https://x.dev/api/inworld/check?code=K7QX-M2PA").includes("K7QX"));
	assert.equal(redactUrl("not a url"), "(unparseable URL)");
});

test("routes: browsers and search crawlers stay on-site; only media players get the YouTube redirect", async () => {
	const browser = { "User-Agent": "Mozilla/5.0 Chrome/142", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "none" };
	const googlebot = { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" };
	for (const headers of [browser, googlebot]) {
		for (const path of ["/lofi%20hip%20hop", "/search?q=lofi%20hip%20hop"]) {
			const r = await call(path, { headers });
			assert.equal(r.status, 302, path);
			assert.equal(r.headers.get("Location"), "/?q=lofi+hip+hop", `${path} stays on this site`);
		}
	}
	// Browsers can still ask for the instant jump explicitly (no upstream needed to see it's not on-site).
	const lucky = await call("/lofi%20hip%20hop?lucky=1", { headers: browser }).catch(() => null);
	assert.ok(!lucky || lucky.headers.get("Location") !== "/?q=lofi+hip+hop");
});

test("SEO: the canonical home page stays indexable; other hosts are noindex", async () => {
	const home = await call("/");
	assert.equal(home.status, 200);
	assert.equal(home.headers.get("X-Robots-Tag"), null);
	const preview = await worker.fetch!(new Request("https://betteryts.example.workers.dev/") as never, env as never, ctx);
	assert.equal(preview.headers.get("X-Robots-Tag"), "noindex");
});

test("routes: library sync uploads and erases through the Worker (not blocked as GET-only)", async () => {
	const path = `/api/sync/${"a".repeat(32)}`;
	const headers = { Authorization: `Bearer ${"b".repeat(64)}`, "Content-Type": "application/json" };
	assert.equal((await call(path, { headers })).status, 404, "nothing synced yet");
	const put = await call(path, { method: "PUT", headers, body: JSON.stringify({ iv: "A".repeat(16), data: "B".repeat(40), baseVersion: 0 }) });
	assert.equal(put.status, 200, await put.clone().text());
	assert.equal(((await put.json()) as { data: { version: number } }).data.version, 1);
	assert.equal((await call(path, { headers })).status, 200);
	assert.equal((await call(path, { method: "DELETE", headers })).status, 200);
});

test("routes: ecosystem uses the updater version and does not cache release lookup failures", async () => {
	upstream = (url) => {
		if (url.endsWith("index.json")) return Response.json({ packages: {} });
		if (url.endsWith("SHA256SUMS.txt")) return new Response(`${"a".repeat(64)}  app-sideload-release.apk\n`);
		if (url.endsWith("BUILD-INFO.txt")) return new Response("Version: 9.8.7\nVersionCode: 500\n");
		if (url.endsWith("app-sideload-release.apk")) return new Response(null, { headers: { "Content-Length": "5000" } });
		return new Response(null, { status: 404 });
	};
	const r = await call("/api/ecosystem");
	const result = (await r.json()) as { projects: { id: string; version: string }[] };
	assert.equal(result.projects.find((p) => p.id === "music")?.version, "9.8.7");
	assert.match(r.headers.get("Cache-Control") ?? "", /s-maxage=600/);
	upstream = () => new Response(null, { status: 503 });
	assert.equal((await call("/api/ecosystem")).headers.get("Cache-Control"), "no-store");
});

test("vrc: search responses with mutable slots are never cached", async () => {
	upstream = () => Response.json({
		contents: [{ videoRenderer: { videoId: "dQw4w9WgXcQ", title: { runs: [{ text: "Test video" }] }, lengthText: { simpleText: "3:00" } } }],
	});
	const r = await call("/vrc/search?q=recovery-regression&live=0");
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("Cache-Control"), "no-store");
	const data = await r.json() as { v: number; ok: boolean; results: { id: string; slot: number }[] };
	assert.equal(data.v, 1);
	assert.equal(data.ok, true);
	assert.equal(data.results.length, 1);
	assert.equal(data.results[0].id, "dQw4w9WgXcQ");
	const video = await call(`/vrc/p/${data.results[0].slot}`);
	assert.equal(video.status, 302);
	assert.equal(video.headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.equal(video.headers.get("Cache-Control"), "no-store");
});

test("vrc readiness: checks pool without asserting external playback", async () => {
	const r = await call("/api/health/vrchat");
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("Cache-Control"), "no-store");
	assert.deepEqual(await r.json(), {
		ok: true, protocol: 1,
		checks: { worker: "ok", pool: "ok", youtube: "not_checked", vrchatPlayback: "not_checked" },
	});
	const bindings = env as unknown as { VRC_POOL: unknown };
	const original = bindings.VRC_POOL;
	try {
		bindings.VRC_POOL = { getByName: () => ({ stats: () => { throw new Error("offline"); } }) };
		const failed = await call("/api/health/vrchat");
		assert.equal(failed.status, 503);
		assert.equal((await failed.json() as { ok: boolean }).ok, false);
	} finally {
		bindings.VRC_POOL = original;
	}
});

test("provider failures: metadata errors do not become false 404s", async () => {
	for (const [upstreamStatus, expected] of [[403, 503], [429, 429], [503, 503], [404, 404]]) {
		upstream = () => new Response(null, { status: upstreamStatus });
		const r = await call("/api/video/dQw4w9WgXcQ");
		assert.equal(r.status, expected);
		assert.equal(r.headers.get("Cache-Control"), "no-store");
	}
	upstream = () => { throw new TypeError("network unavailable"); };
	assert.equal((await call("/api/video/dQw4w9WgXcQ")).status, 502);
});

test("vrc search: provider throttling stops fallback and preserves readable v1 error", async () => {
	let calls = 0;
	upstream = () => { calls++; return new Response(null, { status: 429 }); };
	const r = await call("/vrc/search?q=throttling-regression");
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("Cache-Control"), "no-store");
	const data = await r.json() as { v: number; ok: boolean; error: string };
	assert.equal(data.v, 1);
	assert.equal(data.ok, false);
	assert.match(data.error, /429/);
	assert.equal(calls, 1);
});

test("vrc: cached upstream results are reassigned after slot eviction", async () => {
	const bindings = env as unknown as { VRC_POOL: unknown };
	const originalPool = bindings.VRC_POOL;
	const originalCache = Object.getOwnPropertyDescriptor(globalThis, "caches");
	const store = new Map<string, Response>();
	const isolated = namespace(VrcPool);
	bindings.VRC_POOL = isolated;
	Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: {
		match: async (key: Request) => store.get(key.url)?.clone(),
		put: async (key: Request, value: Response) => { store.set(key.url, value.clone()); },
	} } });
	try {
		let calls = 0;
		upstream = () => {
			calls++;
			return Response.json({ contents: [{ videoRenderer: { videoId: "dQw4w9WgXcQ", title: { runs: [{ text: "Test video" }] }, lengthText: { simpleText: "3:00" } } }] });
		};
		const path = "/vrc/search?q=" + encodeURIComponent("cache #test & slots");
		const first = await call(path);
		const result = await first.json() as { ok: boolean; results: { slot: number; id: string }[] };
		assert.equal(result.ok, true);
		assert.equal(first.headers.get("Cache-Control"), "no-store");
		const old = result.results[0].slot;
		const pool = isolated.getByName("pool-v1");
		pool.assign(Array.from({ length: POOL_SIZE }, (_, i) => ({ kind: "video" as const, key: `v:fill-${i}`, payload: "aaaaaaaaaaa" })));
		assert.notEqual(pool.lookup(old)?.payload, result.results[0].id);
		const second = await call(path);
		const data = await second.json() as typeof result;
		assert.equal(data.ok, true);
		assert.equal(calls, 1, "upstream results were cached");
		assert.equal(second.headers.get("Cache-Control"), "no-store");
		assert.equal((await call(`/vrc/p/${data.results[0].slot}`)).headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		assert.ok([...store.keys()].some((key) => new URL(key).searchParams.get("cursor")?.includes("cache #test & slots")), "cache key preserves reserved query characters");
	} finally {
		bindings.VRC_POOL = originalPool;
		if (originalCache) Object.defineProperty(globalThis, "caches", originalCache);
		else Reflect.deleteProperty(globalThis, "caches");
	}
});

test("vrc: immutable thumbnail cache never makes public pool URLs cacheable", async () => {
	const bindings = env as unknown as { VRC_POOL: unknown };
	const originalPool = bindings.VRC_POOL;
	const originalCache = Object.getOwnPropertyDescriptor(globalThis, "caches");
	const isolated = namespace(VrcPool);
	bindings.VRC_POOL = isolated;
	const pool = isolated.getByName("pool-v1");
	const id = "dQw4w9WgXcQ";
	const [slot, invalid, page] = pool.assign([
		{ kind: "sheet", key: "s:" + id, payload: JSON.stringify([id]) },
		{ kind: "sheet", key: "s:bad", payload: JSON.stringify(["bad"]) },
		{ kind: "page", key: "p:bad", payload: "{" },
	]);
	const cachedImage = new Response(new Uint8Array([255, 216, 255, 217]), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" } });
	Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: {
		match: async (key: Request) => key.url.endsWith("/vrc/sheet/" + id) ? cachedImage.clone() : undefined,
		put: async () => { throw new Error("unexpected cache write"); },
	} } });
	try {
		const image = await call(`/vrc/p/${slot}`);
		assert.equal(image.status, 200);
		assert.equal(image.headers.get("Content-Type"), "image/jpeg");
		assert.equal(image.headers.get("Cache-Control"), "no-store");
		assert.equal(image.headers.get("X-Cache"), "HIT");
		assert.deepEqual(new Uint8Array(await image.arrayBuffer()), new Uint8Array([255, 216, 255, 217]));
		assert.equal(cachedImage.headers.get("Cache-Control"), "public, max-age=3600");
		assert.equal((await call(`/vrc/p/${invalid}`)).status, 404);
		const badPage = await call(`/vrc/p/${page}`);
		assert.equal(badPage.status, 200);
		assert.equal((await badPage.json() as { ok: boolean }).ok, false);
		assert.equal(badPage.headers.get("Cache-Control"), "no-store");
	} finally {
		bindings.VRC_POOL = originalPool;
		if (originalCache) Object.defineProperty(globalThis, "caches", originalCache);
		else Reflect.deleteProperty(globalThis, "caches");
	}
});

test("vrc: aggregate capacity reflects refreshed slots and does not allocate", async () => {
	const bindings = env as unknown as { VRC_POOL: unknown };
	const original = bindings.VRC_POOL;
	const isolated = namespace(VrcPool);
	bindings.VRC_POOL = isolated;
	const clock = fakeClock();
	try {
		const p = isolated.getByName("pool-v1");
		assert.deepEqual(p.capacity(), { size: POOL_SIZE, used: 0, free: POOL_SIZE, recent60s: 0, recent600s: 0, lifetimeSeconds: null });
		const entry = { kind: "video" as const, key: "v:aaaaaaaaaaa", payload: "aaaaaaaaaaa" };
		p.assign([entry, { kind: "link", key: "l:test", payload: "test" }]);
		clock.advance(61000);
		p.assign([entry]);
		const response = await call("/api/health/vrchat/pool");
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await response.json(), { v: 1, ok: true, capacity: { size: POOL_SIZE, used: 2, free: POOL_SIZE - 2, recent60s: 1, recent600s: 2, lifetimeSeconds: null } });
		assert.equal(p.stats().next, 2);
		clock.advance(601000);
		assert.equal(p.capacity().recent600s, 0);
		bindings.VRC_POOL = { getByName: () => ({ capacity: () => { throw new Error("offline"); } }) };
		assert.equal((await call("/api/health/vrchat/pool")).status, 503);
	} finally {
		clock.restore();
		bindings.VRC_POOL = original;
	}
});

test("vrc slot: still redirects when the pool runs older code without touch() (mid-deploy)", async () => {
	const bindings = env as unknown as { VRC_POOL: unknown };
	const original = bindings.VRC_POOL;
	let unhandled = 0;
	const onUnhandled = () => void unhandled++;
	process.on("unhandledRejection", onUnhandled);
	try {
		const old = { lookup: () => ({ kind: "video", key: "v:dQw4w9WgXcQ", payload: "dQw4w9WgXcQ", at: 0 }) };
		bindings.VRC_POOL = { getByName: () => old };
		const r = await call("/vrc/p/5");
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("Location"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		// An RPC stub for an old pool rejects touch() instead of lacking it: that must not surface either.
		bindings.VRC_POOL = { getByName: () => ({ ...old, touch: () => Promise.reject(new Error('The RPC receiver does not implement the method "touch".')) }) };
		assert.equal((await call("/vrc/p/5")).status, 302);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(unhandled, 0);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		bindings.VRC_POOL = original;
	}
});

test("routes: app update comes from its object, or straight from GitHub while a deploy rolls out", async () => {
	const bindings = env as unknown as { RELEASE?: unknown };
	const github = (url: string) => url.endsWith("SHA256SUMS.txt") ? new Response(`${"a".repeat(64)}  app-sideload-release.apk\n`)
		: url.endsWith("BUILD-INFO.txt") ? new Response("Version: 0.10.0\nVersionCode: 183\nBuild: 170\n")
		: url.endsWith(".apk") ? new Response(null, { headers: { "Content-Length": "100" } })
		: new Response("", { status: 403 });
	try {
		for (const setup of [() => (bindings.RELEASE = namespace(AppRelease)), () => delete bindings.RELEASE]) {
			setup();
			upstream = () => new Response("busy", { status: 429 });
			const none = await call("/app/update.json");
			assert.equal(none.status, 503, "never an old hard-coded version");
			assert.equal(none.headers.get("X-Update-Miss"), "sums:429 info:429 apk:-429");

			setup();
			upstream = github;
			const res = await call("/app/update.json");
			assert.equal(res.status, 200);
			const m = (await res.json()) as { versionCode: number; apk: { url: string } };
			assert.equal(m.versionCode, 183);
			assert.equal(m.apk.url, "https://yts.foulfoxhacks.dev/app/BetterYTS-Music-0.10.0-build.170.apk");

			upstream = () => Promise.reject(new Error("offline"));
			const next = await call("/app/update.json");
			if (bindings.RELEASE) assert.equal(next.status, 200, "the object's copy, without asking GitHub");
			else assert.match(next.headers.get("X-Update-Miss") ?? "", /offline/);
		}
		// An old version served while GitHub refuses is shown on the ecosystem page, but not cached there.
		const m = { versionName: "0.10.0", apk: { url: "/a" } };
		for (const [miss, cache] of [["info:429", /no-store/], ["", /max-age/]] as const) {
			bindings.RELEASE = { getByName: () => ({ latestApp: async () => ({ manifest: m, miss }) }) };
			assert.match((await call("/api/ecosystem")).headers.get("Cache-Control") ?? "", cache, miss);
		}
	} finally {
		delete bindings.RELEASE;
	}
});

test("routes: videos over an hour get no lyrics, not another song's", async () => {
	upstream = () => Response.json({ duration: 180, syncedLyrics: "[00:01.00]some other song" });
	const r = await call("/api/lyrics?title=lofi+radio&channel=Lofi+Girl&duration=121601512");
	assert.equal(r.status, 200);
	assert.equal(((await r.json()) as { lyrics: unknown }).lyrics, null);
});
