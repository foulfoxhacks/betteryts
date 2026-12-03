// BetterYTS cross-device listening history. Uses a separate encrypted vault and key-derivation
// domain from the existing library vault. The server sees only ciphertext.
//
// Payload: { format: "betteryts-history", version: 1, entries: [...], ledger: { "h:<videoId>": [logicalTime, playedAt|null] } }
// Tombstones are not age-pruned. At the safety cap we pause instead of allowing a stale device to
// resurrect a deletion. The 300-entry shared cap is independent of the native 500-entry local cap.

import { mergeLedgers, parseCode } from "./sync.js";

export const HISTORY_FORMAT = "betteryts-history";
export const MAX_SHARED_HISTORY = 300;
export const MAX_HISTORY_TOMBSTONES = 3000;
const enc = new TextEncoder();

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes) => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function derive(key, purpose) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode("betteryts-history:" + purpose + ":" + hex(key)));
  return new Uint8Array(digest);
}
export const historyVaultId = async (key) => hex(await derive(key, "id")).slice(0, 32);
export const historyAuthOf = async (key) => hex(await derive(key, "auth"));

async function aesKey(key) {
  return crypto.subtle.importKey("raw", await derive(key, "enc"), "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptHistory(key, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const id = await historyVaultId(key);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, await aesKey(key), enc.encode(plaintext));
  return { iv: b64(iv), data: b64(new Uint8Array(data)) };
}
export async function decryptHistory(key, iv, data) {
  try {
    const id = await historyVaultId(key);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(id) }, await aesKey(key), unb64(data));
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error("The shared history couldn't be decrypted (wrong sync code or corrupted data)");
  }
}

const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);
function index(entries, allowNative = false) {
  if (!Array.isArray(entries) || entries.length > (allowNative ? 500 : MAX_SHARED_HISTORY)) throw new Error("Invalid history payload");
  const result = new Map();
  for (const entry of entries) {
    if (!validId(entry?.id) || !Number.isSafeInteger(entry.at) || entry.at < 0) throw new Error("Invalid history entry");
    const key = "h:" + entry.id;
    if (result.has(key)) throw new Error("Duplicate history entry");
    result.set(key, [String(entry.at), entry]);
  }
  return result;
}
function validateLedger(ledger, now) {
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) throw new Error("Invalid history ledger");
  let tombstones = 0, greatest = 0;
  for (const [key, value] of Object.entries(ledger)) {
    if (!/^h:[A-Za-z0-9_-]{11}$/.test(key) || !Array.isArray(value) || value.length !== 2 ||
      !Number.isSafeInteger(value[0]) || value[0] < 0 ||
      (value[1] !== null && (typeof value[1] !== "string" || !/^(0|[1-9][0-9]*)$/.test(value[1]) || !Number.isSafeInteger(Number(value[1]))))) {
      throw new Error("Invalid history ledger");
    }
    if (value[1] === null) tombstones++;
    greatest = Math.max(greatest, value[0]);
  }
  if (greatest > now + 24 * 60 * 60 * 1000) throw new Error("History sync paused: this device clock is more than 24 hours behind shared history");
  if (tombstones > MAX_HISTORY_TOMBSTONES) throw new Error("History sync paused: too many deletion records. Erase the shared history vault only after every device has stopped sharing.");
  return { greatest, tombstones };
}

/** Pure merge. state is the last accepted local baseline; inputs are never mutated. */
export function mergeHistory(state, localEntries, remoteEntries, remoteLedger, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid history clock");
  const oldLedger = state?.ledger ?? {};
  const oldSnapshot = state?.snapshot ?? {};
  const local = index(localEntries, true);
  const remote = index(remoteEntries);
  const localMeta = validateLedger(oldLedger, now);
  const remoteMeta = validateLedger(remoteLedger, now);
  for (const [key, hash] of Object.entries(oldSnapshot)) {
    if (!/^h:[A-Za-z0-9_-]{11}$/.test(key) || typeof hash !== "string") throw new Error("Invalid history snapshot");
  }

  // Lamport-style logical time keeps new removals later than changes already observed,
  // including a small backwards adjustment to the device wall clock.
  const logicalNow = Math.max(now, localMeta.greatest + 1, remoteMeta.greatest + 1);
  if (!Number.isSafeInteger(logicalNow)) throw new Error("History sync paused: logical clock exhausted");
  const mine = structuredClone(oldLedger);
  // New/replayed entries retain their actual play time. This is intentional: an old history
  // entry arriving from a long-offline device must not outrank a deletion merely because this
  // device is syncing now. A genuinely new play gets a newer "at" value and can win normally.
  for (const [key, [playedAt]] of local) {
    if (oldSnapshot[key] !== playedAt) {
      const eventTime = Number(playedAt);
      const previous = mine[key];
      if (!previous || eventTime > previous[0]) mine[key] = [eventTime, playedAt];
    }
  }
  // Deletions use a logical time newer than every change already observed.
  for (const key of Object.keys(oldSnapshot)) if (!local.has(key)) mine[key] = [logicalNow, null];
  const ledger = mergeLedgers(mine, remoteLedger);

  const live = [];
  for (const [key, [, hash]] of Object.entries(ledger)) {
    if (!/^h:[A-Za-z0-9_-]{11}$/.test(key)) throw new Error("Invalid history ledger");
    if (hash === null) continue;
    const match = [local, remote].map((items) => items.get(key)).find((item) => item?.[0] === hash);
    if (!match) throw new Error("A shared history entry is missing; sync paused to protect your history");
    live.push(match[1]);
  }
  live.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Evicted entries become tombstones, never forgotten records.
  for (const entry of live.slice(MAX_SHARED_HISTORY)) ledger["h:" + entry.id] = [logicalNow, null];
  const entries = live.slice(0, MAX_SHARED_HISTORY);
  const meta = validateLedger(ledger, now);
  if (meta.tombstones > MAX_HISTORY_TOMBSTONES) throw new Error("History sync paused: too many deletion records. Erase the shared history vault only after every device has stopped sharing.");
  const snapshot = Object.fromEntries(entries.map((entry) => ["h:" + entry.id, String(entry.at)]));
  return { entries, ledger, snapshot };
}

/** One GET/merge/CAS PUT round trip against the distinct history vault. */
export async function syncHistoryOnce(state, localEntries, { fetch: f = fetch, now = Date.now(), base = "", isCurrent = () => true } = {}) {
  const check = () => {
    if (!isCurrent()) throw new DOMException("History or sharing settings changed during sync", "AbortError");
  };
  const key = parseCode(state?.code);
  if (!key) throw new Error("Turn on library Sync on a device first, then explicitly enable history sharing");
  index(localEntries, true);
  const id = await historyVaultId(key);
  const url = base + "/api/sync/" + id;
  const headers = { Authorization: "Bearer " + await historyAuthOf(key), "Content-Type": "application/json" };

  for (let attempt = 0; attempt < 3; attempt++) {
    check();
    const get = await f(url, { headers, cache: "no-store" });
    const body = await get.json().catch(() => ({}));
    let version = 0, remoteEntries = [], remoteLedger = {};
    if (get.ok) {
      const data = body?.data;
      if (typeof data?.iv !== "string" || typeof data?.data !== "string" || data.data.length > 3_000_000) throw new Error("The history vault returned an invalid payload");
      const payload = JSON.parse(await decryptHistory(key, data.iv, data.data));
      if (payload.format !== HISTORY_FORMAT || payload.version !== 1 || !Array.isArray(payload.entries)) throw new Error("The shared history uses a newer format; update BetterYTS before syncing");
      version = data.version;
      remoteEntries = payload.entries;
      remoteLedger = payload.ledger ?? {};
    } else if (get.status === 404 && Number(state.version || 0) > 0) {
      // The server may have expired an idle vault or another device may have erased it. Never
      // recreate it from a stale local copy: require a deliberate opt-in/reset instead.
      throw new Error("The shared history vault is missing or was erased. Review this device's local history, then turn sharing off and explicitly enable it again to create a new shared copy.");
    } else if (get.status !== 404) {
      throw new Error(body?.error?.message || "History sync failed (HTTP " + get.status + ")");
    }

    check();
    const merged = mergeHistory(state, localEntries, remoteEntries, remoteLedger, now);
    const uploadNeeded = version === 0 || JSON.stringify(sortKeys(merged.ledger)) !== JSON.stringify(sortKeys(remoteLedger));
    if (uploadNeeded) {
      const sealed = await encryptHistory(key, JSON.stringify({ format: HISTORY_FORMAT, version: 1, entries: merged.entries, ledger: merged.ledger }));
      if (sealed.data.length > 3_000_000) throw new Error("History sync paused: the encrypted history vault is too large");
      check();
      const put = await f(url, { method: "PUT", headers, body: JSON.stringify({ ...sealed, baseVersion: version }) });
      const result = await put.json().catch(() => ({}));
      if (put.status === 409) continue;
      if (!put.ok) throw new Error(result?.error?.message || "Couldn't save shared history (HTTP " + put.status + ")");
      version = result?.data?.version ?? version + 1;
    }

    check();
    state.version = version;
    state.ledger = merged.ledger;
    state.snapshot = merged.snapshot;
    state.lastSync = now;
    state.lastError = null;
    return { ...merged, changed: JSON.stringify(localEntries) !== JSON.stringify(merged.entries), version };
  }
  throw new Error("Other devices kept changing shared history; try syncing again");
}

function sortKeys(value) {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

export async function eraseHistoryVault(code, { fetch: f = fetch, base = "" } = {}) {
  const key = parseCode(code);
  if (!key) throw new Error("No shared history vault is configured");
  const url = base + "/api/sync/" + await historyVaultId(key);
  const response = await f(url, { method: "DELETE", headers: { Authorization: "Bearer " + await historyAuthOf(key) } });
  if (!response.ok && response.status !== 404) throw new Error("Couldn't erase shared history (HTTP " + response.status + ")");
}
