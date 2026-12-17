// Durable Object RPC compatibility across deploys.
//
// A deploy doesn't switch the Worker and its Durable Objects at the same instant: on 2026-12-12 the
// new Worker called a new VrcPool method while the pool still ran the previous code for minutes,
// and every in-world slot answered 502. So:
//   - Worker code must not depend on a Durable Object method that isn't live yet. The snapshot
//     (test/fixtures/do-rpc-surface.json) lists the methods production already has. A call to a
//     method outside the snapshot fails this test, unless the line (or the one above) says
//     "rpc-compat:" with why it's safe (e.g. best effort in waitUntil, with a fallback).
//     Ship the method first; add it to the snapshot in a later change, once that deploy is live.
//   - Don't remove a snapshot method in the same deploy that stops calling it: a Worker still on the
//     old code may call it. Remove the method from the snapshot only once no live Worker calls it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { AppRelease } from "../src/lib/app-release.ts";
import { Room } from "../src/rooms/room.ts";
import { StreamSession } from "../src/stream/session.ts";
import { SyncVault } from "../src/sync/vault.ts";
import { VrcLinks } from "../src/vrc/links.ts";
import { VrcPool } from "../src/vrc/pool.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const classes: Record<string, { cls: { prototype: object }; file: string }> = {
	AppRelease: { cls: AppRelease, file: "src/lib/app-release.ts" },
	Room: { cls: Room, file: "src/rooms/room.ts" },
	StreamSession: { cls: StreamSession, file: "src/stream/session.ts" },
	SyncVault: { cls: SyncVault, file: "src/sync/vault.ts" },
	VrcLinks: { cls: VrcLinks, file: "src/vrc/links.ts" },
	VrcPool: { cls: VrcPool, file: "src/vrc/pool.ts" },
};
const snapshot: Record<string, string[]> = JSON.parse(readFileSync(join(root, "test/fixtures/do-rpc-surface.json"), "utf8"));

function methods(proto: object): string[] {
	return Object.getOwnPropertyNames(proto)
		.filter((n) => n !== "constructor" && typeof Object.getOwnPropertyDescriptor(proto, n)?.value === "function")
		.sort();
}

function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? sources(path) : /\.ts$/.test(name) ? [path] : [];
	});
}

test("do rpc: every Durable Object class is in the snapshot", () => {
	assert.deepEqual(Object.keys(snapshot).sort(), Object.keys(classes).sort());
});

test("do rpc: no snapshot method disappears (a Worker mid-deploy may still call it)", () => {
	for (const [name, { cls }] of Object.entries(classes)) {
		const have = new Set(methods(cls.prototype));
		const gone = snapshot[name].filter((m) => !have.has(m));
		assert.deepEqual(gone, [], `${name} lost ${gone.join(", ")}. Keep it for one deploy, then drop it from test/fixtures/do-rpc-surface.json.`);
	}
});

test("do rpc: Worker code only depends on methods production already has", () => {
	const problems: string[] = [];
	const files = sources(join(root, "src"));
	for (const [name, { cls, file }] of Object.entries(classes)) {
		const fresh = methods(cls.prototype).filter((m) => !snapshot[name].includes(m));
		for (const m of fresh) {
			// Calls on a stub, not a class calling its own method of the same name (this.m()).
			const call = new RegExp(`(?<!\\bthis)\\.${m}\\s*\\(`);
			for (const path of files) {
				if (relative(root, path).split(sep).join("/") === file) continue; // the class itself (this.m())
				const lines = readFileSync(path, "utf8").split("\n");
				lines.forEach((line, i) => {
					if (call.test(line) && !/rpc-compat:/.test(line) && !/rpc-compat:/.test(lines[i - 1] ?? "")) {
						problems.push(`${relative(root, path)}:${i + 1} calls ${name}.${m}(), which production may not have yet`);
					}
				});
			}
		}
	}
	assert.deepEqual(problems, [], "Ship the Durable Object method first (or mark a best-effort call with rpc-compat:), then add it to the snapshot.");
});
