// BetterYTS Music (sideload build) self-update manifest, built from the app repository's latest
// GitHub Release: every passing build of its main branch publishes one (signed APK, SHA256SUMS.txt,
// BUILD-INFO.txt). The app's updater (update/Updater.kt) checks the package name, a higher
// versionCode, the signing certificate, the size and SHA-256 before installing anything, and only
// downloads from this host, so the APK is streamed through /app/BetterYTS-Music-latest.apk.
//
// Everything the updater needs comes from the release's download links (/releases/latest/download/…),
// which aren't subject to GitHub's API limit (60 unauthenticated calls an hour, shared by every Worker
// on the same IP). The API is only asked for the release notes and date, and may fail.
// app-release.ts keeps the result and does the retrying.

const REPO = "foulfoxhacks/betteryts-music";
export const DOWNLOAD = `https://github.com/${REPO}/releases/latest/download`;
/** The same APK under its own release: a manifest's checksum must match its download after the next release too. */
const PINNED = /^\/app\/BetterYTS-Music-(\d+(?:\.\d+){1,3}-build\.\d+)\.apk$/;
/** Where a pinned (or the latest) APK's release files are downloaded from. */
export const releaseUrl = (path: string) => {
	const tag = PINNED.exec(path)?.[1];
	return tag ? `https://github.com/${REPO}/releases/download/v${tag}` : DOWNLOAD;
};
export const isApkPath = (path: string) => path === APK_PATH || PINNED.test(path);
export const RELEASES = `https://api.github.com/repos/${REPO}/releases/latest`;
export const APK_PATH = "/app/BetterYTS-Music-latest.apk";
export const PACKAGE = "dev.foulfoxhacks.betteryts.music";
/** SHA-256 of the release signing certificate (unchanged since 0.9.x). */
export const SIGNER_SHA256 = "b77d81c3041f987ebf26313c3876829bff6f1c16b9e897afa6a8f7e70814622c";
const APK_NAME = "app-sideload-release.apk";

const UA = { "User-Agent": "BetterYTS-Worker" };
const get = (f: typeof fetch, url: string, init: RequestInit = {}) => f(url, { headers: UA, ...init });

export type Manifest = {
	packageName: string;
	versionCode: number;
	versionName: string;
	notes: string;
	released: string | null;
	signerSha256: string;
	apk: { url: string; size: number; sha256: string };
};

/** A small text file from the release, or the HTTP status it failed with. */
async function text(f: typeof fetch, url: string): Promise<string | number> {
	const res = await get(f, url);
	if (!res.ok) return res.status;
	const t = await res.text();
	return t.length <= 64_000 ? t : 413;
}

/** Release notes and date from the API, or nothing (the manifest doesn't need them). */
async function notes(f: typeof fetch): Promise<{ body?: string; published_at?: string }> {
	try {
		const res = await get(f, RELEASES, { headers: { ...UA, Accept: "application/vnd.github+json" } });
		return res.ok ? ((await res.json()) as { body?: string; published_at?: string }) : {};
	} catch {
		return {};
	}
}

/** Why the last manifest() returned null (sent as a response header when there's no fresh manifest). */
export let lastMiss = "";

/**
 * The update manifest for the app, or null when the release lacks what the updater needs. `known` (the
 * last manifest) is returned as it is when it's still the latest release, which takes one small request.
 */
export async function manifest(origin: string, f: typeof fetch = fetch, known?: Manifest): Promise<Manifest | null> {
	// BUILD-INFO first: it names the release, and everything else comes from that one, so a release
	// published in between can't mix its checksum with this one's download.
	const info = await text(f, `${DOWNLOAD}/BUILD-INFO.txt`);
	const build = /^Build:\s*(\d+)\s*$/m.exec(String(info))?.[1];
	const name = /^Version:\s*(\S+)\s*$/m.exec(String(info))?.[1];
	const pinned = `/app/BetterYTS-Music-${name}-build.${build}.apk`;
	const path = PINNED.test(pinned) ? pinned : APK_PATH;
	const code = Number(/^VersionCode:\s*(\d+)\s*$/m.exec(String(info))?.[1]);
	if (known?.released && known.versionCode === code && path !== APK_PATH && known.apk.url === origin + path) return known;
	const [sums, size, rel] = await Promise.all([
		text(f, `${releaseUrl(path)}/SHA256SUMS.txt`),
		get(f, `${releaseUrl(path)}/${APK_NAME}`, { method: "HEAD" }).then((r) => (r.ok ? Number(r.headers.get("Content-Length")) : -r.status)),
		notes(f),
	]);
	const sha = String(sums).split("\n").map((l) => l.trim().split(/\s+/)).find((p) => p[1] === APK_NAME)?.[0]?.toLowerCase();
	if (!sha || !/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(code) || code <= 0 || !name || !(size > 0)) {
		lastMiss = `sums:${typeof sums === "number" ? sums : "ok"} info:${typeof info === "number" ? info : "ok"} apk:${size}`;
		return null;
	}
	const body = (rel.body ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 600);
	return {
		packageName: PACKAGE,
		versionCode: code,
		versionName: name,
		notes: body || `BetterYTS Music ${name}`,
		released: rel.published_at ?? null,
		signerSha256: SIGNER_SHA256,
		apk: { url: origin + path, size, sha256: sha },
	};
}

/** Streams a release's sideload APK (the latest, or the one a manifest names) from GitHub (the updater verifies size, hash and signature). */
export async function apkResponse(path: string = APK_PATH, f: typeof fetch = fetch): Promise<Response | null> {
	const res = await f(`${releaseUrl(path)}/${APK_NAME}`, { headers: UA });
	if (!res.ok || !res.body) return null;
	const len = res.headers.get("Content-Length");
	return new Response(res.body, {
		headers: {
			"Content-Type": "application/vnd.android.package-archive",
			...(len ? { "Content-Length": len } : {}),
			"Content-Disposition": `attachment; filename="BetterYTS-Music.apk"`,
			"Cache-Control": "public, max-age=600",
		},
	});
}
