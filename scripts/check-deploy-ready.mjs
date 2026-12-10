// Refuse accidental production rollback from an old or modified checkout.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function assertDeploymentReady(git) {
	const branch = git("branch", "--show-current");
	if (branch !== "main") throw new Error("Production deployment requires the main branch.");
	if (git("status", "--porcelain", "--untracked-files=normal")) {
		throw new Error("Working tree is not clean. Preserve your local changes before deploying.");
	}
	// Check the server, not a potentially stale origin/main tracking ref.
	git("fetch", "--no-tags", "origin", "main");
	const local = git("rev-parse", "HEAD");
	const remote = git("rev-parse", "FETCH_HEAD");
	if (local !== remote) throw new Error("Local main differs from remote main. Fetch and pull --ff-only before deploying.");
	return local;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const sha = assertDeploymentReady((...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim());
		console.log("Deployment source verified: clean main at " + sha);
	} catch (err) {
		console.error("Deployment blocked: " + (err instanceof Error ? err.message : String(err)));
		process.exitCode = 1;
	}
}
