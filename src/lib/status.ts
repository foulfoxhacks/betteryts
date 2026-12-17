// /api/status: live checks behind the /status page. Every check says what it really looked at:
// a working server is never reported as working playback.

import { search } from "./innertube.ts";
import { json } from "./http.ts";
import type { ClientOptions } from "./types.ts";
import { searchIndex } from "../vrc/open.ts";
import { pool } from "../vrc/pool-client.ts";

export type State = "up" | "degraded" | "down" | "unknown";

export interface Service {
	id: string;
	name: string;
	state: State;
	detail: string;
	/** How long the check took; null when there was nothing to time. */
	ms: number | null;
}

const DEADLINE_MS = 6000;
const SLOW_MS = 4000;
/** Fewer in-world reports than this say nothing about everyone else. */
export const MIN_REPORTS = 5;

/** One failure is often a blip, so a failed check runs once more before anything is called down. */
async function check(id: string, name: string, up: string, run: () => Promise<void>): Promise<Service> {
	const first = await attempt(id, name, up, run);
	return first.state === "down" ? attempt(id, name, up, run) : first;
}

async function attempt(id: string, name: string, up: string, run: () => Promise<void>): Promise<Service> {
	const t = Date.now();
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		await Promise.race([
			run(),
			new Promise<never>((_, no) => {
				timer = setTimeout(() => no(new Error("timed out")), DEADLINE_MS);
			}),
		]);
		const ms = Date.now() - t;
		return ms > SLOW_MS ? { id, name, state: "degraded", detail: "Working, but slow right now.", ms } : { id, name, state: "up", detail: up, ms };
	} catch (err) {
		console.warn(`status: ${id} failed`, err);
		return { id, name, state: "down", detail: "Not answering properly.", ms: Date.now() - t };
	} finally {
		clearTimeout(timer);
	}
}

export function playbackState(id: string, name: string, r: { ok: number; fail: number } | undefined): Service {
	const n = r ? r.ok + r.fail : 0;
	if (!r || n < MIN_REPORTS) return { id, name, state: "unknown", detail: "Not enough reports from worlds in the last 24 hours.", ms: null };
	const share = r.ok / n;
	return { id, name, state: share >= 0.8 ? "up" : share >= 0.3 ? "degraded" : "down", detail: `${r.ok} of ${n} videos started, reported by worlds in the last 24 hours.`, ms: null };
}

async function vrchat(): Promise<Service> {
	const base = { id: "vrchat", name: "VRChat", ms: null };
	try {
		const res = await fetch("https://status.vrchat.com/api/v2/status.json", { signal: AbortSignal.timeout(DEADLINE_MS) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const s = ((await res.json()) as { status?: { indicator?: string; description?: string } }).status;
		const state: State = s?.indicator === "none" ? "up" : s?.indicator === "minor" ? "degraded" : s?.indicator === "major" || s?.indicator === "critical" ? "down" : "unknown";
		return { ...base, state, detail: `VRChat says: ${(s?.description ?? "nothing").slice(0, 120)}` };
	} catch {
		return { ...base, state: "unknown", detail: "VRChat's own status page didn't answer." };
	}
}

export async function statusReport(env: Env, opts: ClientOptions, build: string): Promise<Response> {
	const reports = Promise.resolve()
		// rpc-compat: a pool on older code (mid-deploy) shows as "not enough reports".
		.then(() => pool(env).playback())
		.catch(() => null);
	const [slots, youtube, open, vrc, seen] = await Promise.all([
		check("slots", "In-world video links", "Worlds can get and open video links.", async () => {
			const s = await pool(env).stats();
			if (!(s.size > 0)) throw new Error("bad pool stats");
		}),
		check("youtube-search", "YouTube search", "Search returns results.", async () => {
			const r = await search("music", { type: "video" }, opts);
			if (!r.results.length) throw new Error("no results");
		}),
		check("open-search", "Open video search", "Search returns results.", async () => {
			if (!(await searchIndex("music", 0, 1)).data.length) throw new Error("no results");
		}),
		vrchat(),
		reports,
	]);
	const services: Service[] = [
		{ id: "website", name: "Website and API", state: "up", detail: "Answering requests.", ms: null },
		slots,
		youtube,
		open,
		playbackState("youtube-playback", "YouTube playing in VRChat", seen?.youtube),
		playbackState("open-playback", "Open video playing in VRChat", seen?.open),
		vrc,
	];
	// "ok" covers what BetterYTS runs. Playback and VRChat are shown, not blamed on this server.
	const own = [slots, youtube, open];
	const ok = own.every((s) => s.state !== "down");
	return json({ ok, build, checkedAt: new Date().toISOString(), services }, 200, 60);
}
