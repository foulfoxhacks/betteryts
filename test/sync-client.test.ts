// The website's sync client (web/sync.js): the same vectors as the app's core/src/sync.rs, decrypting
// a ciphertext the app produced, and two browsers syncing through the real vault code.
import assert from "node:assert/strict";
import { test } from "node:test";

import { namespace } from "./support/do.ts";
import { SyncVault } from "../src/sync/vault.ts";
import { syncRoutes } from "../src/sync/routes.ts";
import * as sync from "../web/sync.js";

const SEVENS = new Uint8Array(32).fill(7);

test("sync client: matches the app's fixed vectors", async () => {
	assert.equal(sync.codeOf(SEVENS), "BTS1-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G");
	assert.deepEqual(sync.parseCode(sync.codeOf(SEVENS)), SEVENS);
	assert.deepEqual(sync.parseCode("bts1 0w3g e1r7 0w3g e1r7 0w3g e1r7 0w3g e1r7 0w3g e1r7 0w3g e1r7 0w3g"), SEVENS, "forgiving input");
	assert.equal(sync.parseCode("BTS1-1234"), null);
	assert.equal(await sync.vaultId(SEVENS), "b0d631bf62a827a8f44dcdfce33b8177");
	assert.equal(await sync.authOf(SEVENS), "7f5f4308e30827dc7bb18657ef48ee9b779115e2aff5efb0b9c8eec47ed7629a");
	assert.equal(sync.fnv("hello"), "4f9f2cab");
	const b = { settings: { hiddenChannels: "", hiddenWords: "", skip: { sponsor: true } }, library: { playlists: [{ id: "p1", name: "Road trip", items: [{ id: "aaaaaaaaaaa" }, { id: "bbbbbbbbbbb" }] }] } };
	assert.equal(sync.items(b).get("p:p1")[0], sync.fnv("Road trip\naaaaaaaaaaa,bbbbbbbbbbb"));
	assert.equal(sync.items(b).get("settings")[0], sync.fnv("||sponsor"));
});

test("sync client: decrypts what the app encrypted", async () => {
	// Produced by core/src/sync.rs with the all-sevens key.
	const plain = await sync.decrypt(SEVENS, "eD8Uq7WeFxWw4mdH", "gvVU6w0s+iCYhegqGp/cR/ub9KLbRJnZRDNvmzaTYNBVDcls8TROfGQveIFZPsvGy36O07+JLA==");
	assert.equal(plain, '{"format":"betteryts-sync","version":1}');
	const { iv, data } = await sync.encrypt(SEVENS, "round trip");
	assert.equal(await sync.decrypt(SEVENS, iv, data), "round trip");
	await assert.rejects(sync.decrypt(sync.newKey(), iv, data), /wrong code/);
});

test("sync client: two browsers converge, removals included", async () => {
	const ns = namespace(SyncVault);
	const server = async (url: string, init: RequestInit = {}) => syncRoutes(new Request(url, init), new URL(url).pathname, ns as never);
	const v = (id: string) => ({ id, title: id, channel: "A" });
	const code = sync.codeOf(sync.newKey());
	const a = { code, snapshot: {}, ledger: {} };
	const b = { code, snapshot: {}, ledger: {} };
	const base = "https://yts.foulfoxhacks.dev";

	const libA = { library: { favorites: [v("a"), v("b")], playlists: [], subscriptions: [], history: [{ id: "a", at: 1 }] } };
	let r = await sync.syncOnce(a, libA, { fetch: server, now: 1000, base });
	assert.equal(r.version, 1);
	const libB = { library: { favorites: [], playlists: [{ id: "p1", name: "Mix", items: [v("a")] }], subscriptions: [], history: [] } };
	r = await sync.syncOnce(b, libB, { fetch: server, now: 2000, base });
	assert.deepEqual(r.merged.library.favorites.map((x: { id: string }) => x.id).sort(), ["a", "b"], "B gets A's likes");
	assert.equal(r.merged.library.playlists.length, 1);

	// A unlikes "b" later; after A syncs and B syncs again, "b" is gone on B too.
	const libA2 = { library: { ...r.merged.library, favorites: [v("a")] } };
	await sync.syncOnce(a, { library: { favorites: [v("a"), v("b")], playlists: [{ id: "p1", name: "Mix", items: [v("a")] }], subscriptions: [], history: [] } }, { fetch: server, now: 3000, base });
	await sync.syncOnce(a, libA2, { fetch: server, now: 4000, base });
	r = await sync.syncOnce(b, r.merged, { fetch: server, now: 5000, base });
	assert.deepEqual(r.merged.library.favorites.map((x: { id: string }) => x.id), ["a"], "the removal reached B");
});

test("smart playlists on the website: built-ins and the app's rules, dislikes excluded", async () => {
	const { evaluate, seconds } = await import("../web/music.js");
	const v = (id: string, duration: string) => ({ id, title: `Song ${id}`, channel: "Artist", duration });
	const lib = { favorites: [v("aaaaaaaaaaa", "2:30"), v("bbbbbbbbbbb", "25:00"), v("ccccccccccc", "3:10")], history: [{ ...v("aaaaaaaaaaa", "2:30"), at: 1 }], playlists: [], disliked: [v("ccccccccccc", "3:10")] };
	assert.equal(seconds("1:02:05"), 3725);
	assert.deepEqual(evaluate(lib, { source: "all", maxSeconds: 180 }).map((x: { id: string }) => x.id), ["aaaaaaaaaaa"]);
	assert.deepEqual(evaluate(lib, { source: "favorites", maxPlays: 0 }).map((x: { id: string }) => x.id), ["bbbbbbbbbbb"], "never played, and the disliked one is left out");
	assert.deepEqual(evaluate(lib, { source: "favorites", sort: "longest" })[0].id, "bbbbbbbbbbb");
});

test("sync client: a large library (≈1 MB) encrypts and decrypts", async () => {
	const big = "x".repeat(1_000_000);
	const { iv, data } = await sync.encrypt(SEVENS, big);
	assert.equal(await sync.decrypt(SEVENS, iv, data), big);
});

test("sync client: a superseded round neither uploads stale edits nor commits a late response", async () => {
	const local = { library: { favorites: [{ id: "aaaaaaaaaaa" }] } };
	for (const changeDuring of ["GET", "PUT"]) {
		const state = { code: sync.codeOf(SEVENS), snapshot: {}, ledger: {} };
		const original = structuredClone(state);
		let current = true;
		const calls: string[] = [];
		const server = async (_url: string, init: RequestInit = {}) => {
			const method = init.method ?? "GET";
			calls.push(method);
			if (method === changeDuring) current = false;
			return method === "GET"
				? new Response(null, { status: 404 })
				: Response.json({ data: { version: 1 } });
		};
		await assert.rejects(sync.syncOnce(state, local, { fetch: server, isCurrent: () => current }), { name: "AbortError" });
		assert.deepEqual(state, original, "the previous merge baseline remains available");
		assert.deepEqual(calls, changeDuring === "GET" ? ["GET"] : ["GET", "PUT"]);
	}
});

test("sync client: device queue is kept locally and excluded from the encrypted upload", async () => {
	const state = { code: sync.codeOf(SEVENS), snapshot: {}, ledger: {} };
	const local = { library: { queue: [{ id: "aaaaaaaaaaa" }], history: [{ id: "bbbbbbbbbbb", at: 33 }] } };
	let sent = false;
	const server = async (_url: string, init: RequestInit = {}) => {
		if (init.method !== "PUT") return new Response(null, { status: 404 });
		const { iv, data } = JSON.parse(String(init.body));
		const upload = JSON.parse(await sync.decrypt(SEVENS, iv, data));
		assert.equal(upload.backup.library.queue, undefined);
		assert.equal(upload.backup.library.history, undefined, "history never piggybacks on the shared library vault");
		sent = true;
		return Response.json({ data: { version: 1 } });
	};
	const r = await sync.syncOnce(state, local, { fetch: server });
	assert.equal(sent, true);
	assert.deepEqual(r.merged.library.queue, local.library.queue);
});

test("sync client: an erase reports server failure and accepts an already absent vault", async () => {
	const code = sync.codeOf(SEVENS);
	await assert.rejects(sync.eraseVault(code, { fetch: async () => new Response(null, { status: 503 }) }), /HTTP 503/);
	await sync.eraseVault(code, { fetch: async () => new Response(null, { status: 404 }) });
});

test("a newer encrypted vault is never rewritten by a v1 browser", async () => {
	const state = { code: sync.codeOf(SEVENS), ledger: { "f:gone": [100, null] }, snapshot: {} };
	const before = structuredClone(state);
	const sealed = await sync.encrypt(SEVENS, JSON.stringify({ format: "betteryts-sync", version: 2 }));
	const methods: string[] = [];
	const server = async (_url: string, init: RequestInit = {}) => {
		methods.push(init.method ?? "GET");
		return Response.json({ data: { ...sealed, version: 8 } });
	};
	await assert.rejects(sync.syncOnce(state, { library: {} }, { fetch: server }), /newer version/);
	assert.deepEqual(methods, ["GET"]);
	assert.deepEqual(state, before);
});

const mix = (id: string, track: string, name = "Mix") => ({ id, name, items: [{ id: track }] });
const library = (...playlists: ReturnType<typeof mix>[]) => ({ library: { playlists } });
function playlistDevices() {
	const ns = namespace(SyncVault);
	const base = "https://fixture.invalid";
	const fetch = async (url: string, init: RequestInit = {}) => syncRoutes(new Request(url, init), new URL(url).pathname, ns as never);
	const code = sync.codeOf(sync.newKey());
	const state = () => ({ code, snapshot: {}, ledger: {} });
	return { a: state(), b: state(), base, fetch };
}

test("concurrent playlist edits retain both versions through a stale PUT and a reloaded client", async () => {
	const { a, b, ...opts } = playlistDevices();
	const seed = library(mix("p1", "aaaaaaaaaaa"));
	await sync.syncOnce(a, seed, { ...opts, now: 1000 });
	await sync.syncOnce(b, seed, { ...opts, now: 1500 });
	const before = structuredClone(b);
	const local = library(mix("p1", "bbbbbbbbbbb"));
	const otherEdit = library(mix("p1", "ccccccccccc", "Trip"));
	let putCalls = 0;
	const race = async (url: string, init: RequestInit = {}) => {
		if (init.method === "PUT" && ++putCalls === 1) await sync.syncOnce(a, otherEdit, { ...opts, now: 3000 });
		return opts.fetch(url, init);
	};
	const r = await sync.syncOnce(b, local, { ...opts, fetch: race, now: 2000 });
	assert.equal(putCalls, 2);
	const lists = r.merged.library.playlists;
	assert.deepEqual(lists.map((p) => [p.id, p.name, p.items[0].id]), [
		["p1", "Trip", "ccccccccccc"],
		["679da39f262597d5", "Conflict copy: Mix", "bbbbbbbbbbb"],
	]);
	const replay = await sync.syncOnce(before, local, { ...opts, now: 2200 });
	assert.equal(replay.version, r.version, "a retry with the same winner does not upload or add another copy");
	assert.equal(replay.merged.library.playlists.length, 2);
	const peer = await sync.syncOnce(a, otherEdit, { ...opts, now: 4000 });
	assert.deepEqual(peer.merged.library.playlists.map((p) => p.id).sort(), ["679da39f262597d5", "p1"]);
});

test("when a concurrent playlist deletion wins, the other edit survives as a copy", async () => {
	const { a, b, ...opts } = playlistDevices();
	const seed = library(mix("p1", "aaaaaaaaaaa"));
	await sync.syncOnce(a, seed, { ...opts, now: 1000 });
	await sync.syncOnce(b, seed, { ...opts, now: 1100 });
	await sync.syncOnce(a, library(), { ...opts, now: 3000 });
	const r = await sync.syncOnce(b, library(mix("p1", "bbbbbbbbbbb")), { ...opts, now: 2000 });
	assert.equal(r.merged.library.playlists.length, 1);
	assert.notEqual(r.merged.library.playlists[0].id, "p1");
	assert.equal(r.merged.library.playlists[0].items[0].id, "bbbbbbbbbbb");
});

test("a full library pauses the round before a conflict copy can displace a playlist", async () => {
	const { a, b, ...opts } = playlistDevices();
	const rest = Array.from({ length: 99 }, (_, i) => mix(`rest${i}`, "aaaaaaaaaaa"));
	const seed = library(mix("p1", "aaaaaaaaaaa"), ...rest);
	await sync.syncOnce(a, seed, { ...opts, now: 1000 });
	await sync.syncOnce(b, seed, { ...opts, now: 1100 });
	await sync.syncOnce(a, library(mix("p1", "ccccccccccc"), ...rest), { ...opts, now: 3000 });
	const before = structuredClone(b);
	const calls: string[] = [];
	const fetch = (url: string, init: RequestInit = {}) => {
		calls.push(init.method ?? "GET");
		return opts.fetch(url, init);
	};
	await assert.rejects(sync.syncOnce(b, library(mix("p1", "bbbbbbbbbbb"), ...rest), { ...opts, fetch, now: 2000 }), /no room/);
	assert.deepEqual(calls, ["GET"]);
	assert.deepEqual(b, before);
});
test("existing library sync preserves browser history locally without uploading it", async () => {
	const state = { code: sync.codeOf(SEVENS), snapshot: {}, ledger: {} };
	const localHistory = [{ id: "aaaaaaaaaaa", at: 123, title: "Local watch" }];
	const local = { library: { favorites: [], playlists: [], subscriptions: [], disliked: [], history: localHistory } };
	let uploaded;
	const server = async (_url: string, init: RequestInit = {}) => {
		if (init.method !== "PUT") return new Response(null, { status: 404 });
		const { iv, data } = JSON.parse(String(init.body));
		uploaded = JSON.parse(await sync.decrypt(SEVENS, iv, data));
		return Response.json({ data: { version: 1 } });
	};
	const result = await sync.syncOnce(state, local, { fetch: server });
	assert.equal(uploaded.backup.library.history, undefined);
	assert.deepEqual(result.merged.library.history, localHistory, "the browser keeps its unshared history");
});
test("library sync never imports legacy history from the v1 library vault", async () => {
	const state = { code: sync.codeOf(SEVENS), snapshot: {}, ledger: {} };
	const legacy = [{ id: "bbbbbbbbbbb", title: "Old shared watch", channel: "Artist", at: 456 }];
	const sealed = await sync.encrypt(SEVENS, JSON.stringify({
		format: sync.FORMAT,
		version: 1,
		backup: { library: { history: legacy, favorites: [], playlists: [], subscriptions: [], disliked: [] } },
		ledger: {},
	}));
	const calls: string[] = [];
	const server = async (_url: string, init: RequestInit = {}) => {
		calls.push(init.method ?? "GET");
		if ((init.method ?? "GET") === "GET") return Response.json({ data: { version: 9, ...sealed } });
		throw new Error("A legacy history entry must not cause a library-vault write");
	};
	const local = { library: { history: [] } };
	const result = await sync.syncOnce(state, local, { fetch: server });
	assert.deepEqual(result.merged.library.history, [], "legacy remote history is never imported");
	assert.deepEqual(calls, ["GET"], "ignoring legacy history does not rewrite the vault");
});

test("history merge preserves an offline deletion and another device's new play", async () => {
	const { mergeHistory } = await import("../web/history-sync.js");
	const a = { id: "aaaaaaaaaaa", at: 100 }, b = { id: "bbbbbbbbbbb", at: 200 };
	const seed = mergeHistory({}, [a], [], {}, 1000);
	const remote = mergeHistory(seed, [a, b], seed.entries, seed.ledger, 1500);
	const offline = mergeHistory(seed, [], remote.entries, remote.ledger, 2000);
	assert.deepEqual(offline.entries, [b]);
	assert.deepEqual(offline.ledger, { "h:aaaaaaaaaaa": [2000, null], "h:bbbbbbbbbbb": [200, "200"] });
	assert.deepEqual(seed.entries, [a], "the shared baseline remains intact");
	assert.throws(() => mergeHistory({}, [], [], { "h:aaaaaaaaaaa": [10, "100"] }, 1000), /missing/);
});

test("history merge limits the shared set and rejects malformed ledger entries", async () => {
	const { mergeHistory } = await import("../web/history-sync.js");
	const local = Array.from({ length: 301 }, (_, n) => ({ id: String(n).padStart(11, "0"), at: n }));
	const merged = mergeHistory({}, local, [], {}, 1000);
	assert.equal(merged.entries.length, 300);
	assert.equal(merged.snapshot["h:00000000000"], undefined);
	assert.deepEqual(merged.ledger["h:00000000000"], [1000, null], "eviction is remembered as a durable tombstone");
	const cleared = mergeHistory(merged, [], merged.entries, merged.ledger, 2000);
	assert.equal(cleared.entries.length, 0);
	assert.ok(Object.values(cleared.ledger).every(([, hash]) => hash === null));
	assert.throws(() => mergeHistory({}, [], [], { "h:aaaaaaaaaaa": [10, "01"] }, 1000), /Invalid history ledger/);
	assert.throws(() => mergeHistory({}, [], [], { "h:aaaaaaaaaaa": [10, 1] }, 1000), /Invalid history ledger/);
});
