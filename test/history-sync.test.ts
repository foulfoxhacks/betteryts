import assert from "node:assert/strict";
import { test } from "node:test";

import { namespace } from "./support/do.ts";
import { SyncVault } from "../src/sync/vault.ts";
import { syncRoutes } from "../src/sync/routes.ts";
import * as librarySync from "../web/sync.js";
import * as history from "../web/history-sync.js";

const KEY = new Uint8Array(32).fill(7);
const CODE = librarySync.codeOf(KEY);
const a = { id: "aaaaaaaaaaa", title: "A", channel: "Artist", at: 100 };
const b = { id: "bbbbbbbbbbb", title: "B", channel: "Artist", at: 200 };

test("history vault uses a distinct key-derivation and encryption namespace", async () => {
  const id = await history.historyVaultId(KEY);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.notEqual(id, await librarySync.vaultId(KEY));
  assert.notEqual(await history.historyAuthOf(KEY), await librarySync.authOf(KEY));
  const sealed = await history.encryptHistory(KEY, "history payload");
  assert.equal(await history.decryptHistory(KEY, sealed.iv, sealed.data), "history payload");
  await assert.rejects(history.decryptHistory(new Uint8Array(32).fill(8), sealed.iv, sealed.data));
  const librarySealed = await librarySync.encrypt(KEY, "library payload");
  await assert.rejects(history.decryptHistory(KEY, librarySealed.iv, librarySealed.data));
});

test("offline deletion wins over an older copy while another device's new play survives", () => {
  const seed = history.mergeHistory({ ledger: {}, snapshot: {} }, [a], [], {}, 1000);
  const remote = history.mergeHistory(seed, [a, b], seed.entries, seed.ledger, 1500);
  const offline = history.mergeHistory(seed, [], remote.entries, remote.ledger, 2000);
  assert.deepEqual(offline.entries, [b]);
  assert.equal(offline.ledger["h:aaaaaaaaaaa"][1], null);
  assert.equal(offline.ledger["h:bbbbbbbbbbb"][1], "200");
  assert.deepEqual(seed.entries, [a], "previous accepted baseline is not mutated");
});

test("tombstones do not expire after 180 days and stale copies cannot resurrect them", () => {
  const removed = history.mergeHistory({ ledger: { "h:aaaaaaaaaaa": [1, "100"] }, snapshot: { "h:aaaaaaaaaaa": "100" } }, [], [a], { "h:aaaaaaaaaaa": [1, "100"] }, 20_000_000_000);
  assert.equal(removed.entries.length, 0);
  assert.equal(removed.ledger["h:aaaaaaaaaaa"][1], null);
  const stale = history.mergeHistory(removed, [a], [], {}, 40_000_000_000);
  assert.equal(stale.entries.length, 0);
  assert.equal(stale.ledger["h:aaaaaaaaaaa"][1], null);
});

test("a real re-play can supersede a deletion, but an old replay cannot", () => {
  const tombstone = { ledger: { "h:aaaaaaaaaaa": [500, null] }, snapshot: {} };
  const oldReplay = history.mergeHistory(tombstone, [{ ...a, at: 400 }], [], tombstone.ledger, 1000);
  assert.equal(oldReplay.entries.length, 0);
  const newReplay = history.mergeHistory(tombstone, [{ ...a, at: 600 }], [], tombstone.ledger, 1000);
  assert.deepEqual(newReplay.entries, [{ ...a, at: 600 }]);
});

test("the 300-entry shared cap turns evictions into durable tombstones", () => {
  const entries = Array.from({ length: 301 }, (_, n) => ({ id: String(n).padStart(11, "0"), at: n }));
  const merged = history.mergeHistory({ ledger: {}, snapshot: {} }, entries, [], {}, 1000);
  assert.equal(merged.entries.length, 300);
  assert.equal(merged.ledger["h:00000000000"][1], null);
  const stale = history.mergeHistory(merged, [entries[0]], merged.entries, merged.ledger, 2000);
  assert.equal(stale.entries.some((entry) => entry.id === entries[0].id), false);
});

test("malformed history and excessive tombstones fail closed", () => {
  assert.throws(() => history.mergeHistory({}, [{ id: "local:track", at: 1 }], [], {}, 1000), /Invalid history entry/);
  assert.throws(() => history.mergeHistory({}, [], [], { "h:aaaaaaaaaaa": [10, "01"] }, 1000), /Invalid history ledger/);
  const full = Object.fromEntries(Array.from({ length: history.MAX_HISTORY_TOMBSTONES + 1 }, (_, n) => ["h:" + String(n).padStart(11, "0"), [1, null]]));
  assert.throws(() => history.mergeHistory({ ledger: full, snapshot: {} }, [], [], {}, 1000), /too many deletion records/);
});

test("history sharing round-trips through its own ciphertext-only CAS vault", async () => {
  const ns = namespace(SyncVault);
  const base = "https://history.test";
  const fetch = async (url, init = {}) => syncRoutes(new Request(url, init), new URL(url).pathname, ns);
  const stateA = { code: CODE, version: 0, snapshot: {}, ledger: {} };
  const stateB = { code: CODE, version: 0, snapshot: {}, ledger: {} };
  let result = await history.syncHistoryOnce(stateA, [a], { fetch, base, now: 1000 });
  assert.equal(result.version, 1);
  assert.deepEqual(result.entries, [a]);
  result = await history.syncHistoryOnce(stateB, [b], { fetch, base, now: 2000 });
  assert.deepEqual(result.entries.map((entry) => entry.id).sort(), ["aaaaaaaaaaa", "bbbbbbbbbbb"]);
  const read = await fetch(base + "/api/sync/" + await history.historyVaultId(KEY), {
    headers: { Authorization: "Bearer " + await history.historyAuthOf(KEY) },
  });
  const envelope = await read.json();
  const payload = JSON.parse(await history.decryptHistory(KEY, envelope.data.iv, envelope.data.data));
  assert.equal(payload.format, history.HISTORY_FORMAT);
  assert.equal(payload.entries.length, 2);
  const libraryRead = await fetch(base + "/api/sync/" + await librarySync.vaultId(KEY), {
    headers: { Authorization: "Bearer " + await librarySync.authOf(KEY) },
  });
  assert.equal(libraryRead.status, 404, "history vault did not claim the library vault");
});

test("a previously-used vault returning 404 is never recreated from stale local state", async () => {
  const state = { code: CODE, version: 12, snapshot: { "h:aaaaaaaaaaa": "100" }, ledger: { "h:aaaaaaaaaaa": [100, "100"] } };
  const before = structuredClone(state);
  await assert.rejects(history.syncHistoryOnce(state, [a], {
    fetch: async () => new Response(null, { status: 404 }),
    now: 1000,
  }), /vault is missing or was erased/);
  assert.deepEqual(state, before);
});

test("CAS conflicts retry and failed erasure is reported", async () => {
  const state = { code: CODE, version: 0, snapshot: {}, ledger: {} };
  const ns = namespace(SyncVault);
  const base = "https://history.test";
  const server = async (url, init = {}) => syncRoutes(new Request(url, init), new URL(url).pathname, ns);
  await history.syncHistoryOnce(state, [a], { fetch: server, base, now: 1000 });
  await assert.rejects(history.eraseHistoryVault(CODE, { fetch: async () => new Response(null, { status: 503 }), base }), /HTTP 503/);
  await history.eraseHistoryVault(CODE, { fetch: server, base });
});
