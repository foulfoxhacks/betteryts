// /vrc/* endpoints for in-world search (protocol v1, see docs/vrchat-protocol.md).

import { cached, CORS_HEADERS, redirect, text } from "../lib/http.ts";
import { search } from "../lib/innertube.ts";
import { boolParam, intParam, queryFromSearchParams } from "../lib/query.ts";
import type { ClientOptions, Item, SearchFilters, VideoItem } from "../lib/types.ts";
import { pool, withPool } from "./pool-client.ts";
import { clock, publicHttps, searchOpen } from "./open.ts";
import { POOL_SIZE, PROTOCOL_VERSION, REPORT_SOURCES, type ReportSource, type SlotEntry } from "./protocol.ts";
import { linkSlot } from "./linking.ts";
import { renderSheet, SHEET, sheetLayout } from "./sheet.ts";
import { venues } from "../stream/routes.ts";
import { VENUE_RE } from "../stream/venue.ts";

const PER_PAGE = SHEET.cols * SHEET.rows;

/** Everything needed to (re)build one page of in-world results. Stored in "page" slots. */
export interface PageCursor {
	q: string;
	sort?: SearchFilters["sort"];
	upload?: SearchFilters["upload"];
	live: boolean;
	minlen: number;
	maxlen: number;
	hl: string;
	gl: string;
	/** YouTube continuation token for the underlying results page (null = first page). */
	token: string | null;
	/** How many filtered videos of that underlying page were already shown. */
	offset: number;
}

const json = (data: unknown, maxAge = 0) =>
	new Response(JSON.stringify(data), {
		status: 200,
		headers: {
			...CORS_HEADERS,
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": maxAge ? `public, max-age=${maxAge}, s-maxage=${maxAge}` : "no-store",
		},
	});

const fail = (error: string) => json({ v: PROTOCOL_VERSION, ok: false, error });

export function cursorFromUrl(url: URL, opts: ClientOptions): PageCursor {
	const sort = url.searchParams.get("sort");
	const upload = url.searchParams.get("upload");
	return {
		q: queryFromSearchParams(url),
		sort: (["rating", "date", "views"] as const).find((s) => s === sort),
		upload: (["hour", "today", "week", "month", "year"] as const).find((s) => s === upload),
		live: boolParam(url, "live", true),
		minlen: intParam(url, "minlen", 0, 0, 86400),
		maxlen: intParam(url, "maxlen", 0, 0, 86400),
		hl: opts.hl,
		gl: opts.gl,
		token: null,
		offset: 0,
	};
}

/** Videos that can actually play in a world player. */
export function playable(items: Item[], c: Pick<PageCursor, "live" | "minlen" | "maxlen">): VideoItem[] {
	return items.filter((i): i is VideoItem => {
		if (i.type !== "video" || i.isShort || i.upcoming || i.shelf) return false;
		if (i.live && !c.live) return false;
		if (c.minlen && (i.durationSeconds ?? 0) < c.minlen) return false;
		if (c.maxlen && i.durationSeconds !== null && i.durationSeconds > c.maxlen) return false;
		return true;
	});
}

/** Slice one page out of a results page and work out where the next one starts. */
export function paginate(videos: VideoItem[], cursor: PageCursor, youtubeNext: string | null) {
	const shown = videos.slice(cursor.offset, cursor.offset + PER_PAGE);
	let next: PageCursor | null = null;
	if (cursor.offset + PER_PAGE < videos.length) next = { ...cursor, offset: cursor.offset + PER_PAGE };
	else if (youtubeNext) next = { ...cursor, token: youtubeNext, offset: 0 };
	return { shown, next };
}

async function hashKey(s: string): Promise<string> {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function buildPage(cursor: PageCursor, env: Env, ctx: ExecutionContext, clientVersion: string) {
	if (!cursor.q && !cursor.token) return fail("Type a search after q=");
	const filters: SearchFilters = { type: "video", sort: cursor.sort, upload: cursor.upload };
	const opts: ClientOptions = { hl: cursor.hl, gl: cursor.gl, clientVersion };
	// Cache immutable upstream results, never the mutable baked URL slot assignments.
	const key = `vrc/source-v3?${new URLSearchParams({ cursor: JSON.stringify({ ...cursor, offset: 0, clientVersion }) })}`;
	const source = await cached(key, ctx, async () => json(await search(cursor.q, filters, opts, cursor.token ?? undefined), 300));
	const r = (await source.json()) as Awaited<ReturnType<typeof search>>;
	const { shown, next } = paginate(playable(r.results, cursor), cursor, r.next);

	const entries: SlotEntry[] = shown.map((v) => ({ kind: "video", key: `v:${v.id}`, payload: v.id }));
	const ids = shown.map((v) => v.id);
	if (ids.length) entries.push({ kind: "sheet", key: `s:${ids.join(",")}`, payload: JSON.stringify(ids) });
	if (next) {
		const payload = JSON.stringify(next);
		entries.push({ kind: "page", key: `p:${await hashKey(payload)}`, payload });
	}
	const slots = entries.length ? await withPool(env, async (p) => p.assign(entries)) : [];

	return json(
		{
			v: PROTOCOL_VERSION,
			ok: true,
			query: cursor.q,
			count: shown.length,
			sheet: ids.length ? { slot: slots[shown.length], ...sheetLayout() } : null,
			next: next ? slots[slots.length - 1] : null,
			results: shown.map((v, i) => ({
				slot: slots[i],
				id: v.id,
				title: v.title,
				channel: v.channel?.name ?? "",
				duration: v.duration ?? "",
				views: v.views ?? "",
				published: v.published ?? "",
				live: v.live,
				cell: i,
			})),
		},
	);
}

/** Where an open-video page starts. Stored in "page" slots, told apart from a PageCursor by `src`. */
interface OpenCursor {
	src: "open";
	q: string;
	start: number;
}

/** One page of open videos, in the same v1 shape as YouTube results, so released panels can show it. */
async function buildOpenPage(cursor: OpenCursor, env: Env, ctx: ExecutionContext) {
	const source = await cached(`vrc/open-v1?${new URLSearchParams({ q: cursor.q, start: String(cursor.start) })}`, ctx, async () =>
		json(await searchOpen(cursor.q, cursor.start, PER_PAGE), 600),
	);
	const { videos, next } = (await source.json()) as Awaited<ReturnType<typeof searchOpen>>;
	const entries: SlotEntry[] = videos.map((v) => ({ kind: "media", key: `m:${v.id}`, payload: v.stream }));
	if (videos.length) {
		const thumbs = JSON.stringify(videos.map((v) => v.thumb));
		entries.push({ kind: "sheet", key: `s:${await hashKey(thumbs)}`, payload: thumbs });
	}
	if (next !== null) {
		const payload = JSON.stringify({ src: "open", q: cursor.q, start: next } satisfies OpenCursor);
		entries.push({ kind: "page", key: `p:${await hashKey(payload)}`, payload });
	}
	const slots = entries.length ? await withPool(env, async (p) => p.assign(entries)) : [];
	return json({
		v: PROTOCOL_VERSION,
		ok: true,
		query: cursor.q,
		source: "open",
		count: videos.length,
		sheet: videos.length ? { slot: slots[videos.length], ...sheetLayout() } : null,
		next: next !== null ? slots[slots.length - 1] : null,
		results: videos.map((v, i) => ({
			slot: slots[i],
			id: v.id,
			title: v.title,
			channel: v.channel,
			duration: v.seconds ? clock(v.seconds) : "",
			views: v.views === null ? "" : `${v.views.toLocaleString("en-US")} views`,
			published: v.published,
			live: false,
			cell: i,
		})),
	});
}

/** /vrc/report/{source}/{ok|fail}: a world says whether a video started. Anonymous; feeds /status. */
export async function vrcReport(source: string, result: string, env: Env, caller: string): Promise<Response> {
	if (!(REPORT_SOURCES as readonly string[]).includes(source)) return text("BetterYTS: unknown report\n", 404);
	try {
		// rpc-compat: best effort; a pool on older code (mid-deploy) just doesn't count this one.
		const counted = await pool(env).countPlayback(source as ReportSource, result === "ok", caller);
		return json({ v: PROTOCOL_VERSION, ok: true, counted });
	} catch (err) {
		console.warn("vrc report failed", err);
		return json({ v: PROTOCOL_VERSION, ok: false, error: "Not counted" });
	}
}

/** Read-only backend readiness, not a claim that YouTube or VRChat can play. */
export async function vrcHealth(env: Env): Promise<Response> {
	let poolReady = false;
	try {
		const stats = await pool(env).stats();
		poolReady = stats.size === POOL_SIZE && Number.isInteger(stats.used) && stats.used >= 0 && stats.used <= POOL_SIZE &&
			Number.isInteger(stats.next) && stats.next >= 0 && stats.next < POOL_SIZE;
	} catch {
		console.warn("vrc health: pool unavailable");
	}
	return new Response(JSON.stringify({
		ok: poolReady,
		protocol: PROTOCOL_VERSION,
		checks: { worker: "ok", pool: poolReady ? "ok" : "failed", youtube: "not_checked", vrchatPlayback: "not_checked" },
	}), { status: poolReady ? 200 : 503, headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Coarse pool pressure for capacity planning, not playback health or a lease guarantee. */
export async function vrcCapacity(env: Env): Promise<Response> {
	try {
		const capacity = await pool(env).capacity();
		return json({ v: PROTOCOL_VERSION, ok: true, capacity });
	} catch {
		return new Response(JSON.stringify({ v: PROTOCOL_VERSION, ok: false, error: "Pool capacity unavailable" }), {
			status: 503, headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
		});
	}
}

export function vrcInfo(origin: string): Response {
	return json(
		{
			v: PROTOCOL_VERSION,
			poolSize: POOL_SIZE,
			poolUrl: `${origin}/vrc/p/{slot}`,
			searchPrefix: `${origin}/vrc/search?q=`,
			sheet: sheetLayout(),
		},
		3600,
	);
}

export async function vrcSearch(url: URL, env: Env, ctx: ExecutionContext, opts: ClientOptions): Promise<Response> {
	const cursor = cursorFromUrl(url, opts);
	if (!cursor.q) return fail("Type a search after q=");
	try {
		if (url.searchParams.get("src") === "open") return await buildOpenPage({ src: "open", q: cursor.q, start: 0 }, env, ctx);
		return await buildPage(cursor, env, ctx, opts.clientVersion);
	} catch (err) {
		console.error("vrc search failed", err);
		return fail(err instanceof Error ? err.message : "Search failed");
	}
}

/** "live:<venue>:<request id>" → that venue's request started playing. */
export async function liveStarted(key: string): Promise<void> {
	const m = /^live:([a-z0-9-]{3,32}):([0-9a-f-]{36})$/.exec(key);
	const ns = venues();
	if (!m || !ns) return;
	await ns.getByName(m[1]).started(m[2]);
}

/** /vrc/live/{name} and /vrc/community/{name}: what a world shows and plays. Public and read-only: names and titles only. */
export async function vrcLive(name: string, what: "feed" | "community" | "whitelist" = "feed"): Promise<Response> {
	const ns = venues();
	const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Access-Control-Allow-Origin": "*" };
	if (!ns || !VENUE_RE.test(name)) return new Response(JSON.stringify({ v: 1, ok: false, message: "Unknown world link." }), { status: 404, headers });
	try {
		return new Response(JSON.stringify(await (what === "feed" ? ns.getByName(name).feed() : what === "whitelist" ? ns.getByName(name).whitelist() : ns.getByName(name).community())), { headers });
	} catch (err) {
		console.error(JSON.stringify({ event: "venue_feed_failed", error: err instanceof Error ? err.name : "unknown" }));
		return new Response(JSON.stringify({ v: 1, ok: false, message: "The stream link is unavailable right now." }), { status: 503, headers });
	}
}

export async function vrcSlot(slotText: string, env: Env, ctx: ExecutionContext, origin: string, clientVersion: string, ip = "unknown"): Promise<Response> {
	const slot = Number(slotText);
	if (!Number.isInteger(slot) || slot < 0 || slot >= POOL_SIZE) return text("BetterYTS: no such slot\n", 404);
	const entry = await withPool(env, async (p) => p.lookup(slot));
	// rpc-compat: best effort, never on the response path; a pool on older code (mid-deploy) may lack touch().
	if (entry) ctx.waitUntil(Promise.resolve().then(() => pool(env).touch(slot)).catch(() => {}));
	if (!entry) return text("BetterYTS: this slot is empty or expired. Search again.\n", 404);

	switch (entry.kind) {
		case "video":
			if (!/^[A-Za-z0-9_-]{11}$/.test(entry.payload)) return text("BetterYTS: invalid video slot. Search again.\n", 404);
			// A stream request played in a world (src/stream/venue.ts): tell its world link, off the response path.
			if (entry.key.startsWith("live:")) ctx.waitUntil(liveStarted(entry.key).catch(() => {}));
			// No caching: slots are reused (least recently used first), so a cached redirect could play the wrong video.
			return redirect(`https://www.youtube.com/watch?v=${entry.payload}`, 0);
		case "media": {
			// Straight to the video's own site: nothing is fetched, kept or relayed here.
			const stream = publicHttps(entry.payload);
			return stream ? redirect(stream, 0) : text("BetterYTS: invalid video slot. Search again.\n", 404);
		}
		case "sheet": {
			try {
				const ids: unknown = JSON.parse(entry.payload);
				if (!Array.isArray(ids) || ids.length < 1 || ids.length > PER_PAGE ||
					!ids.every((id) => id === null || (typeof id === "string" && (/^[A-Za-z0-9_-]{11}$/.test(id) || publicHttps(id))))) {
					return text("BetterYTS: invalid thumbnail slot. Search again.\n", 404);
				}
				// Cache the immutable image by video IDs, not the public mutable pool URL.
				const image = await cached(`vrc/sheet/${ids.every((id) => id?.length === 11) ? ids.join(",") : await hashKey(entry.payload)}`, ctx, () => renderSheet(ids, env, origin));
				const headers = new Headers(image.headers);
				headers.set("Cache-Control", "no-store");
				return new Response(image.body, { status: image.status, headers });
			} catch (err) {
				console.error("sheet render failed", err);
				return text("BetterYTS: thumbnails unavailable\n", 503);
			}
		}
		case "page": {
			try {
				const cursor = JSON.parse(entry.payload) as PageCursor | OpenCursor;
				if ("src" in cursor) return await buildOpenPage(cursor, env, ctx);
				return await buildPage(cursor, env, ctx, clientVersion);
			} catch (err) {
				return fail(err instanceof Error ? err.message : "Search failed");
			}
		}
		case "link":
			return linkSlot(entry.payload, env, ip);
		default:
			return text("BetterYTS: unknown slot type\n", 500);
	}
}
