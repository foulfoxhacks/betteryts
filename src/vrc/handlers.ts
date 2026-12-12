// /vrc/* endpoints for in-world search (protocol v1, see docs/vrchat-protocol.md).

import { cached, CORS_HEADERS, redirect, text } from "../lib/http.ts";
import { search } from "../lib/innertube.ts";
import { boolParam, intParam, queryFromSearchParams } from "../lib/query.ts";
import type { ClientOptions, Item, SearchFilters, VideoItem } from "../lib/types.ts";
import type { VrcPool } from "./pool.ts";
import { POOL_SIZE, PROTOCOL_VERSION, type SlotEntry } from "./protocol.ts";
import { linkSlot } from "./linking.ts";
import { renderSheet, SHEET, sheetLayout } from "./sheet.ts";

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

function pool(env: Env) {
	// One global pool instance; the binding names the Worker by string, so type it explicitly.
	return (env.VRC_POOL as unknown as DurableObjectNamespace<VrcPool>).getByName("pool-v1");
}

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
	const slots = entries.length ? await pool(env).assign(entries) : [];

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
		return await buildPage(cursor, env, ctx, opts.clientVersion);
	} catch (err) {
		console.error("vrc search failed", err);
		return fail(err instanceof Error ? err.message : "Search failed");
	}
}

export async function vrcSlot(slotText: string, env: Env, ctx: ExecutionContext, origin: string, clientVersion: string, ip = "unknown"): Promise<Response> {
	const slot = Number(slotText);
	if (!Number.isInteger(slot) || slot < 0 || slot >= POOL_SIZE) return text("BetterYTS: no such slot\n", 404);
	const slots = pool(env);
	const entry = await slots.lookup(slot);
	// rpc-compat: best effort, never on the response path; a pool on older code (mid-deploy) may lack touch().
	if (entry) ctx.waitUntil(Promise.resolve().then(() => slots.touch(slot)).catch(() => {}));
	if (!entry) return text("BetterYTS: this slot is empty or expired. Search again.\n", 404);

	switch (entry.kind) {
		case "video":
			if (!/^[A-Za-z0-9_-]{11}$/.test(entry.payload)) return text("BetterYTS: invalid video slot. Search again.\n", 404);
			// No caching: slots are reused (least recently used first), so a cached redirect could play the wrong video.
			return redirect(`https://www.youtube.com/watch?v=${entry.payload}`, 0);
		case "sheet": {
			try {
				const ids: unknown = JSON.parse(entry.payload);
				if (!Array.isArray(ids) || ids.length < 1 || ids.length > PER_PAGE ||
					!ids.every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id))) {
					return text("BetterYTS: invalid thumbnail slot. Search again.\n", 404);
				}
				// Cache the immutable image by video IDs, not the public mutable pool URL.
				const image = await cached(`vrc/sheet/${ids.join(",")}`, ctx, () => renderSheet(ids, env, origin));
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
				const cursor = JSON.parse(entry.payload) as PageCursor;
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
