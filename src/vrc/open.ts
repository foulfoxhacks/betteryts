// Open video for in-world search: videos from PeerTube, whose sites publish direct stream links.
// VRChat's players open those without YouTube support in VRChat's resolver.
//
// Nothing is stored or relayed here. A search finds videos through the Sepia Search index, asks each
// video's own site for its stream, and puts that link in a pool slot; playing is a redirect to it.

const INDEX = "https://sepiasearch.org/api/v1/search/videos";
const BATCH = 16;
/** Upstream requests one search may make (a Worker on the free plan gets 50). Each video takes up to two. */
const BUDGET = 46;
const DEADLINE_MS = 5000;

export interface OpenVideo {
	id: string;
	title: string;
	channel: string;
	seconds: number;
	views: number | null;
	published: string;
	/** Direct stream (HLS master playlist or MP4) that has sound at every quality a player can pick. */
	stream: string;
	thumb: string | null;
}

interface File {
	resolution?: { id?: number };
	hasAudio?: boolean;
	hasVideo?: boolean;
	fileUrl?: string;
}

export interface VideoDetails {
	files?: File[];
	streamingPlaylists?: { playlistUrl?: string; files?: File[] }[];
	previewPath?: string;
	isLive?: boolean;
}

interface IndexVideo {
	uuid?: string;
	url?: string;
	name?: string;
	duration?: number;
	views?: number;
	publishedAt?: string;
	isLive?: boolean;
	nsfw?: boolean;
	channel?: { displayName?: string };
}

/** An https link to a public host name (no IP addresses, ports or credentials), or null. */
export function publicHttps(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length > 1000) return null;
	try {
		const u = new URL(raw);
		const ok = u.protocol === "https:" && !u.port && !u.username && !u.password && /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(u.hostname) && !/\.(local|localhost|internal)$/.test(u.hostname);
		return ok ? u.href : null;
	} catch {
		return null;
	}
}

/**
 * The stream to play, or null when a player would get silence or nothing. Newer PeerTube sites split
 * sound from picture; VRChat opens a single link, so those videos can't be offered.
 */
export function streamOf(v: VideoDetails): string | null {
	for (const p of v.streamingPlaylists ?? []) {
		const files = (p.files ?? []).filter((f) => (f.resolution?.id ?? 0) > 0);
		const url = publicHttps(p.playlistUrl);
		if (url && files.length && files.every((f) => f.hasAudio === true)) return url;
	}
	// One plain MP4: the best up to 1080p, because the player can't switch quality on it.
	const mp4 = (v.files ?? [])
		.map((f) => ({ h: f.resolution?.id ?? 0, audio: f.hasAudio === true, url: publicHttps(f.fileUrl) }))
		.filter((f) => f.h > 0 && f.audio && f.url && /\.mp4$/i.test(new URL(f.url).pathname))
		.sort((a, b) => b.h - a.h);
	return (mp4.find((f) => f.h <= 1080) ?? mp4[mp4.length - 1])?.url ?? null;
}

async function getJson<T>(url: string, cacheTtl: number): Promise<T> {
	const res = await fetch(url, {
		headers: { Accept: "application/json", "User-Agent": "BetterYTS (+https://yts.foulfoxhacks.dev)" },
		signal: AbortSignal.timeout(DEADLINE_MS),
		cf: { cacheTtl, cacheEverything: true },
	} as RequestInit);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return (await res.json()) as T;
}

/** True if the stream answers right now with what a player needs. Reads a few bytes at most of an MP4. */
async function answers(stream: string): Promise<boolean> {
	try {
		const hls = /\.m3u8$/i.test(new URL(stream).pathname);
		const res = await fetch(stream, { headers: hls ? {} : { Range: "bytes=0-1" }, signal: AbortSignal.timeout(DEADLINE_MS) });
		if (res.ok && hls) return (await res.text()).trimStart().startsWith("#EXTM3U");
		await res.body?.cancel();
		return res.ok;
	} catch {
		return false;
	}
}

async function details(v: IndexVideo): Promise<OpenVideo | null> {
	const page = publicHttps(v.url);
	if (!page || v.nsfw || v.isLive || !/^[0-9a-f-]{36}$/i.test(v.uuid ?? "")) return null;
	const site = new URL(page).origin;
	try {
		const d = await getJson<VideoDetails>(`${site}/api/v1/videos/${v.uuid}`, 3600);
		const stream = d.isLive ? null : streamOf(d);
		if (!stream || !(await answers(stream))) return null;
		return {
			id: v.uuid as string,
			title: (v.name ?? "").slice(0, 200),
			channel: (v.channel?.displayName || new URL(site).hostname).slice(0, 100),
			seconds: Math.max(0, Math.floor(v.duration ?? 0)),
			views: typeof v.views === "number" ? v.views : null,
			published: (v.publishedAt ?? "").slice(0, 10),
			stream,
			thumb: d.previewPath ? publicHttps(new URL(d.previewPath, site).href) : null,
		};
	} catch {
		return null; // That one site is slow or down; the rest of the results still count.
	}
}

export async function searchIndex(q: string, start: number, count: number): Promise<{ total: number; data: IndexVideo[] }> {
	const p = new URLSearchParams({ search: q, start: String(start), count: String(count), nsfw: "false", isLive: "false", sort: "-match" });
	const r = await getJson<{ total?: number; data?: IndexVideo[] }>(`${INDEX}?${p}`, 300);
	return { total: r.total ?? 0, data: Array.isArray(r.data) ? r.data : [] };
}

/** Up to `want` playable videos from index position `start`, and where the next page begins (null = end). */
export async function searchOpen(q: string, start: number, want: number): Promise<{ videos: OpenVideo[]; next: number | null }> {
	const videos: OpenVideo[] = [];
	let at = start;
	for (let budget = BUDGET; budget > 2; ) {
		const count = Math.min(BATCH, Math.floor((budget - 1) / 2));
		budget -= 1 + count * 2;
		const { total, data } = await searchIndex(q, at, count);
		const found = await Promise.all(data.map(details));
		for (let i = 0; i < found.length; i++) {
			at++;
			const v = found[i];
			if (v) videos.push(v);
			if (videos.length === want) return { videos, next: at < total ? at : null };
		}
		if (data.length < count || at >= total) return { videos, next: null };
	}
	return { videos, next: at };
}

export function clock(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = String(seconds % 60).padStart(2, "0");
	return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
