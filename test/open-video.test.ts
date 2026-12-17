// Open videos in in-world search, playback reports and /api/status, through the real router.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { env } from "cloudflare:workers";
import { fakeClock, namespace } from "./support/do.ts";
import { VrcPool } from "../src/vrc/pool.ts";
import { clock, publicHttps, streamOf } from "../src/vrc/open.ts";
import { playbackState } from "../src/lib/status.ts";

Object.assign(env as object, { DEFAULT_HL: "en", DEFAULT_GL: "US", YT_CLIENT_VERSION: "2.20251114.01.00", VRC_POOL: namespace(VrcPool) });
const worker = (await import("../src/index.ts")).default;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const call = (path: string, ip = "203.0.113.1") =>
	worker.fetch!(new Request(`https://yts.foulfoxhacks.dev${path}`, { headers: { "CF-Connecting-IP": ip } }) as never, env as never, ctx);

const realFetch = globalThis.fetch;
let upstream: (url: URL) => Response | Promise<Response>;
const blocked = () => {
	throw new Error("unexpected upstream call");
};
upstream = blocked;
globalThis.fetch = (async (input: RequestInfo | URL) => upstream(new URL(input instanceof Request ? input.url : String(input)))) as typeof fetch;
afterEach(() => {
	upstream = blocked;
});
process.on("exit", () => (globalThis.fetch = realFetch));

const HLS = "https://tube.example.org/hls/master.m3u8";
const muxed = { streamingPlaylists: [{ playlistUrl: HLS, files: [{ resolution: { id: 2160 }, hasAudio: true }, { resolution: { id: 720 }, hasAudio: true }] }], previewPath: "/p.jpg" };
const split = { streamingPlaylists: [{ playlistUrl: HLS, files: [{ resolution: { id: 1080 }, hasAudio: false }, { resolution: { id: 0 }, hasAudio: true }] }] };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** An index of `n` videos on one site; `detail(i)` answers for the i-th. */
function peertube(n: number, detail: (i: number) => object | null, stream = () => new Response("#EXTM3U\n")) {
	upstream = (u) => {
		if (u.href === HLS) return stream();
		if (u.hostname === "sepiasearch.org") {
			const start = Number(u.searchParams.get("start"));
			const count = Number(u.searchParams.get("count"));
			assert.equal(u.searchParams.get("nsfw"), "false");
			const data = Array.from({ length: Math.max(0, Math.min(count, n - start)) }, (_, k) => ({
				uuid: uuid(start + k), url: `https://tube.example.org/videos/watch/${uuid(start + k)}`, name: `Video ${start + k}`, duration: 3725, views: 1234, channel: { displayName: "Chan" },
			}));
			return Response.json({ total: n, data });
		}
		const d = detail(Number(u.pathname.slice(-12)));
		return d ? Response.json(d) : new Response("gone", { status: 500 });
	};
}

interface Page {
	ok: boolean;
	count: number;
	source?: string;
	next: number | null;
	sheet: { slot: number } | null;
	results: { slot: number; title: string; duration: string; cell: number }[];
}

test("open video: only streams with sound are offered", () => {
	assert.equal(streamOf(muxed), HLS);
	assert.equal(streamOf(split), null, "split sound would play silently");
	const mp4 = (id: number, hasAudio = true) => ({ resolution: { id }, hasAudio, fileUrl: `https://tube.example.org/${id}.mp4` });
	assert.equal(streamOf({ files: [mp4(2160), mp4(1080), mp4(480)] }), "https://tube.example.org/1080.mp4", "a plain file can't switch quality");
	assert.equal(streamOf({ files: [mp4(1440)] }), "https://tube.example.org/1440.mp4");
	assert.equal(streamOf({ files: [mp4(720, false)] }), null);
	assert.equal(streamOf({ files: [{ resolution: { id: 0 }, hasAudio: true, fileUrl: "https://tube.example.org/a.mp4" }] }), null, "sound only");
	assert.equal(streamOf({}), null);
});

test("open video: links must be public https host names", () => {
	assert.equal(publicHttps("https://tube.example.org/a"), "https://tube.example.org/a");
	for (const bad of ["http://tube.example.org/a", "https://127.0.0.1/a", "https://[::1]/a", "https://localhost/a", "https://x.internal/a", "https://u:p@tube.example.org/", "https://tube.example.org:8443/", "javascript:alert(1)", "", null]) {
		assert.equal(publicHttps(bad), null, String(bad));
	}
	assert.equal(clock(59), "0:59");
	assert.equal(clock(3725), "1:02:05");
});

test("open video: a search skips silent and broken videos, and a slot redirects to the stream", async () => {
	peertube(6, (i) => (i === 1 ? split : i === 2 ? null : muxed));
	const r = (await (await call("/vrc/search?src=open&q=forest")).json()) as Page;
	assert.equal(r.ok, true);
	assert.equal(r.source, "open");
	assert.deepEqual(r.results.map((v) => v.title), ["Video 0", "Video 3", "Video 4", "Video 5"]);
	assert.deepEqual(r.results.map((v) => v.cell), [0, 1, 2, 3]);
	assert.equal(r.results[0].duration, "1:02:05");
	assert.equal(r.next, null);
	assert.ok(r.sheet);
	upstream = blocked; // playing must not need another lookup
	const play = await call(`/vrc/p/${r.results[0].slot}`);
	assert.equal(play.status, 302);
	assert.equal(play.headers.get("Location"), HLS);
	assert.match(play.headers.get("Cache-Control") ?? "", /no-store/);
});

test("open video: the next page goes on where the first stopped", async () => {
	peertube(30, () => muxed);
	const one = (await (await call("/vrc/search?src=open&q=long")).json()) as Page;
	assert.equal(one.count, 12);
	assert.equal(one.results[11].title, "Video 11");
	const two = (await (await call(`/vrc/p/${one.next}`)).json()) as Page;
	assert.equal(two.results[0].title, "Video 12");
	const three = (await (await call(`/vrc/p/${two.next}`)).json()) as Page;
	assert.equal(three.count, 6);
	assert.equal(three.next, null);
});

test("open video: a stream that doesn't answer is never listed, within the request budget", async () => {
	for (const dead of [() => new Response("gone", { status: 404 }), () => new Response("<html>")]) {
		let calls = 0;
		peertube(100, () => muxed, dead);
		const inner = upstream;
		upstream = (u) => (calls++, inner(u));
		const r = (await (await call(`/vrc/search?src=open&q=dead${dead().status}`)).json()) as Page;
		assert.equal(r.count, 0);
		assert.ok(r.next !== null, "later videos may still work");
		assert.ok(calls <= 46, `${calls} upstream requests`);
	}
});

test("open video: an index failure is an in-world message, not a crash", async () => {
	upstream = () => new Response("no", { status: 503 });
	const r = await call("/vrc/search?src=open&q=down");
	assert.equal(r.status, 200);
	assert.equal(((await r.json()) as Page).ok, false);
});

test("playback reports: counted once per caller per 5 seconds, for a day", async () => {
	const clockNow = fakeClock();
	try {
		const p = (env as unknown as { VRC_POOL: { getByName(n: string): VrcPool } }).VRC_POOL.getByName("pool-v1");
		assert.equal((await call("/vrc/report/youtube/fail", "198.51.100.1")).status, 200);
		assert.equal(((await (await call("/vrc/report/youtube/fail", "198.51.100.1")).json()) as { counted: boolean }).counted, false);
		await call("/vrc/report/open/ok", "198.51.100.2");
		clockNow.advance(6000);
		await call("/vrc/report/youtube/ok", "198.51.100.1");
		assert.deepEqual(p.playback(), { youtube: { ok: 1, fail: 1 }, open: { ok: 1, fail: 0 } });
		assert.equal((await call("/vrc/report/nope/ok")).status, 404);
		assert.equal((await call("/vrc/report/youtube/maybe")).status, 404);
		clockNow.advance(25 * 3_600_000);
		assert.deepEqual(p.playback(), { youtube: { ok: 0, fail: 0 }, open: { ok: 0, fail: 0 } });
	} finally {
		clockNow.restore();
	}
});

test("status: playback needs enough reports, and never turns a working server into working video", () => {
	assert.equal(playbackState("a", "A", undefined).state, "unknown");
	assert.equal(playbackState("a", "A", { ok: 4, fail: 0 }).state, "unknown");
	assert.equal(playbackState("a", "A", { ok: 9, fail: 1 }).state, "up");
	assert.equal(playbackState("a", "A", { ok: 5, fail: 5 }).state, "degraded");
	assert.equal(playbackState("a", "A", { ok: 0, fail: 5 }).state, "down");
});

test("status: one failed check isn't an outage", async () => {
	let n = 0;
	peertube(5, () => muxed);
	const inner = upstream;
	upstream = (u) => (u.hostname === "sepiasearch.org" && n++ === 0 ? new Response("no", { status: 503 }) : inner(u));
	const { statusReport } = await import("../src/lib/status.ts");
	const s = (await (await statusReport(env as never, { hl: "en", gl: "US", clientVersion: "2.20251114.01.00" }, "test")).json()) as { services: { id: string; state: string }[] };
	assert.equal(s.services.find((x) => x.id === "open-search")?.state, "up");
});

test("status: failing searches are reported as down with HTTP 200", async () => {
	upstream = () => new Response("no", { status: 503 });
	const r = await call("/api/status");
	assert.equal(r.status, 200);
	const s = (await r.json()) as { ok: boolean; services: { id: string; state: string }[] };
	const state = Object.fromEntries(s.services.map((x) => [x.id, x.state]));
	assert.equal(s.ok, false);
	assert.equal(state.slots, "up");
	assert.equal(state["open-search"], "down");
	assert.equal(state["youtube-search"], "down");
	assert.equal(state.vrchat, "unknown");
});
