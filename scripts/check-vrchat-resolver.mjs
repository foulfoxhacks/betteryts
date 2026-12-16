#!/usr/bin/env node
// Runs the yt-dlp VRChat uses on this PC on fresh search results, by direct YouTube URL and by
// BetterYTS slot. Says whether a "video won't play" comes from the resolver or from BetterYTS.
// Prints no resolved (signed) URLs, downloads no media and changes nothing in VRChat's folder.
// Usage: node scripts/check-vrchat-resolver.mjs [search] [path to yt-dlp]
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { classifyResolve, requireSlot } from "./vrchat-diagnostic-contract.mjs";

const run = promisify(execFile);
const [query = "daft punk", exe = join(homedir(), "AppData/LocalLow/VRChat/VRChat/Tools/yt-dlp.exe")] = process.argv.slice(2);
const base = "https://yts.foulfoxhacks.dev";

async function resolves(url) {
	try {
		const { stdout } = await run(exe, ["--no-cache-dir", "-f", "(mp4/best)[height<=?1080][height>=?64][width>=?64]", "--get-url", url], { timeout: 60_000 });
		return /^https?:/m.test(stdout);
	} catch (err) {
		if (err.code === "ENOENT") throw new Error(`No yt-dlp at ${exe}. Start VRChat once, or pass its path.`);
		return false;
	}
}

const version = await run(exe, ["--version"]).then((r) => r.stdout.trim(), () => "unknown (missing, or replaced by another tool)");
const response = await fetch(`${base}/vrc/search?q=${encodeURIComponent(query)}`, { headers: { "User-Agent": "BetterYTS-Diagnostic/1.0 UnityPlayer" }, signal: AbortSignal.timeout(15_000) });
const page = await response.json();
if (!page.ok || !page.results?.length) throw new Error(page.error || "Search returned nothing");

const tally = { ok: 0, redirect: 0, resolver: 0, flaky: 0 };
for (const { id, slot } of page.results.slice(0, 5)) {
	const result = classifyResolve(await resolves(`https://www.youtube.com/watch?v=${id}`), await resolves(`${base}/vrc/p/${requireSlot(slot)}`));
	tally[result]++;
	console.log(`${id}  ${result}`);
}
console.log(JSON.stringify({ ytDlp: version, ...tally }));
if (tally.redirect) console.log("BetterYTS: direct YouTube URLs work but BetterYTS slots don't.");
else if (tally.resolver) console.log("Resolver: direct YouTube URLs fail too, so this isn't BetterYTS. VRChat's yt-dlp needs an update.");
process.exitCode = tally.redirect ? 1 : 0;
