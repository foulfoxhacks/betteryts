// Proposed history contract. This is a merge primitive; it does not enable history sharing.
// Callers must store state only after a successful version-checked write.
import { mergeLedgers, prune, updateLedger } from "./sync.js";

const MAX_HISTORY = 300;
const idOk = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);
function index(entries) {
	const out = new Map();
	for (const entry of entries) {
		if (!idOk(entry?.id) || !Number.isSafeInteger(entry.at) || entry.at < 0) throw new Error("Invalid history entry");
		const key = "h:" + entry.id;
		if (out.has(key)) throw new Error("Duplicate history entry");
		out.set(key, [String(entry.at), entry]);
	}
	return out;
}

function validateLedger(ledger) {
	if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) throw new Error("Invalid history ledger");
	for (const [key, entry] of Object.entries(ledger)) {
		if (!/^h:[A-Za-z0-9_-]{11}$/.test(key) || !Array.isArray(entry) || entry.length !== 2 ||
			!Number.isSafeInteger(entry[0]) || entry[0] < 0 ||
			(entry[1] !== null && (typeof entry[1] !== "string" || !/^(0|[1-9][0-9]*)$/.test(entry[1]) || !Number.isSafeInteger(Number(entry[1])))))
			throw new Error("Invalid history ledger");
	}
}

/** Merge newest plays and removals after an offline period; state is never mutated. */
export function mergeHistory(state, local, remote, remoteLedger, now) {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid history clock");
	validateLedger(state.ledger ?? {});
	validateLedger(remoteLedger);
	const mine = index(local), theirs = index(remote);
	const ledger = updateLedger(structuredClone(state.ledger ?? {}), state.snapshot ?? {}, mine, now);
	const merged = prune(mergeLedgers(ledger, remoteLedger), now);
	const live = [];
	for (const [key, [, hash]] of Object.entries(merged)) {
		if (!/^h:[A-Za-z0-9_-]{11}$/.test(key)) throw new Error("Invalid history ledger");
		if (hash === null) continue;
		const item = [mine, theirs].map((m) => m.get(key)).find((v) => v?.[0] === hash);
		if (!item) throw new Error("A synced history entry is missing; try syncing again");
		live.push(item[1]);
	}
	live.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const entries = live.slice(0, MAX_HISTORY);
	for (const item of live.slice(MAX_HISTORY)) delete merged["h:" + item.id];
	return { entries, ledger: merged, snapshot: Object.fromEntries(entries.map((e) => ["h:" + e.id, String(e.at)])) };
}
