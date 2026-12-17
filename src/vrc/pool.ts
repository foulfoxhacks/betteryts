// VRChat URL pool (protocol v1, see docs/vrchat-protocol.md).
//
// Worlds bake https://yts.foulfoxhacks.dev/vrc/p/0 … /vrc/p/{POOL_SIZE-1} at edit time, because
// Udon can't build URLs at runtime. This Durable Object hands out those slots and remembers what
// each one points at: a video, a thumbnail sheet, or a next page of results.
//
// Empty slots are filled in order. Once the pool is full, the slot handed out or played least
// recently is reused (LRU on `at`), never one a search just returned or a player just loaded: a
// slot stays valid until POOL_SIZE other entries have been handed out after its last use.

import { DurableObject } from "cloudflare:workers";

import { POOL_SIZE, REPORT_SOURCES, type ReportSource, type SlotEntry, type SlotKind } from "./protocol.ts";

export { POOL_SIZE, type SlotEntry, type SlotKind };

export class VrcPool extends DurableObject<Env> {
	private sql: SqlStorage;
	/** Last report per caller, in memory only: addresses are never stored. */
	private reporters = new Map<string, number>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS slots (slot INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, at INTEGER NOT NULL)",
		);
		this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
		this.sql.exec("CREATE INDEX IF NOT EXISTS slots_at ON slots (at, slot)");
		this.sql.exec("CREATE TABLE IF NOT EXISTS playback (hour INTEGER NOT NULL, source TEXT NOT NULL, ok INTEGER NOT NULL, fail INTEGER NOT NULL, PRIMARY KEY (hour, source))");
	}

	/** Returns one slot per entry, reusing existing slots for keys already in the ring. */
	assign(entries: SlotEntry[]): number[] {
		return this.ctx.storage.transactionSync(() => {
			const now = Date.now();
			const meta = this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'next'").toArray()[0];
			let next = meta ? meta.v : 0;
			if (new Set(entries.map((e) => e.key)).size > POOL_SIZE) throw new Error("VRChat pool batch exceeds capacity");
			// Protect all existing slots referenced by this batch before allocating anything.
			// Otherwise a wraparound can evict a slot returned earlier (or needed later) in this response.
			const assigned = new Map<string, number>();
			const reserved = new Set<number>();
			for (const e of entries) {
				const existing = this.sql.exec<{ slot: number }>("SELECT slot FROM slots WHERE key = ?", e.key).toArray()[0];
				if (existing) {
					assigned.set(e.key, existing.slot);
					reserved.add(existing.slot);
				}
			}
			const out: number[] = [];
			for (const e of entries) {
				const existing = assigned.get(e.key);
				if (existing !== undefined) {
					this.sql.exec("UPDATE slots SET payload = ?, at = ? WHERE slot = ?", e.payload, now, existing);
					out.push(existing);
					continue;
				}
				const slot = this.freeSlot(next, reserved) ?? this.leastRecent(reserved);
				if (slot >= next) next = (slot + 1) % POOL_SIZE;
				assigned.set(e.key, slot);
				reserved.add(slot);
				// REPLACE evicts whatever previously held this slot (the least recently used entry).
				this.sql.exec(
					"INSERT OR REPLACE INTO slots (slot, kind, key, payload, at) VALUES (?, ?, ?, ?, ?)",
					slot,
					e.kind,
					e.key,
					e.payload,
					now,
				);
				out.push(slot);
			}
			this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('next', ?)", next);
			return out;
		});
	}

	/** The next empty slot from `from` on, while the pool is still filling up; null once it is full. */
	private freeSlot(from: number, reserved: Set<number>): number | null {
		for (let slot = from; slot < POOL_SIZE; slot++) {
			if (reserved.has(slot)) continue;
			if (!this.sql.exec("SELECT 1 FROM slots WHERE slot = ?", slot).toArray().length) return slot;
			// Slots fill in order, so an occupied slot past the reserved ones means the pool is full.
			return null;
		}
		return null;
	}

	/** The slot handed out or played least recently, skipping slots this batch already holds. */
	private leastRecent(reserved: Set<number>): number {
		const rows = this.sql.exec<{ slot: number }>("SELECT slot FROM slots ORDER BY at, slot LIMIT ?", reserved.size + 1).toArray();
		const row = rows.find((r) => !reserved.has(r.slot));
		if (!row) throw new Error("VRChat pool has no slot to reuse");
		return row.slot;
	}

	/**
	 * Marks a slot a player just loaded as used, so it isn't the next one reused. At most one write a
	 * minute per slot. Separate from lookup() so a Worker never depends on it: during a deploy the
	 * Worker can briefly talk to a pool still running older code without this method.
	 */
	touch(slot: number): void {
		const now = Date.now();
		this.sql.exec("UPDATE slots SET at = ? WHERE slot = ? AND at < ?", now, slot, now - 60_000);
	}

	lookup(slot: number): (SlotEntry & { at: number }) | null {
		const row = this.sql
			.exec<{ kind: SlotKind; key: string; payload: string; at: number }>("SELECT kind, key, payload, at FROM slots WHERE slot = ?", slot)
			.toArray()[0];
		return row ? { kind: row.kind, key: row.key, payload: row.payload, at: row.at } : null;
	}

	/**
	 * Aggregate assignment recency only; no video IDs, link codes, IPs or individual timestamps.
	 * `lifetimeSeconds`: once the pool is full, how long ago the least recently used slot was last
	 * handed out or loaded, i.e. roughly how long a slot stays valid at current traffic (null while
	 * empty slots remain, because nothing is reused yet).
	 */
	capacity(): { size: number; used: number; free: number; recent60s: number; recent600s: number; lifetimeSeconds: number | null } {
		const now = Date.now();
		const row = this.sql.exec<{ used: number; recent60s: number; recent600s: number }>(
			"SELECT COUNT(*) AS used, COALESCE(SUM(CASE WHEN at >= ? THEN 1 ELSE 0 END), 0) AS recent60s, COALESCE(SUM(CASE WHEN at >= ? THEN 1 ELSE 0 END), 0) AS recent600s FROM slots",
			now - 60000, now - 600000,
		).toArray()[0];
		const used = row?.used ?? 0;
		const oldest = used >= POOL_SIZE ? this.sql.exec<{ at: number }>("SELECT at FROM slots ORDER BY at, slot LIMIT 1").toArray()[0]?.at : undefined;
		const lifetimeSeconds = oldest === undefined ? null : Math.max(0, Math.floor((now - oldest) / 1000));
		return { size: POOL_SIZE, used, free: POOL_SIZE - used, recent60s: row?.recent60s ?? 0, recent600s: row?.recent600s ?? 0, lifetimeSeconds };
	}

	/** Counts one "the video started / didn't start" from a world, at most one per caller every 5 seconds. */
	countPlayback(source: ReportSource, ok: boolean, caller: string): boolean {
		const now = Date.now();
		if (now - (this.reporters.get(caller) ?? 0) < 5000) return false;
		if (this.reporters.size >= 5000) this.reporters.clear();
		this.reporters.set(caller, now);
		const hour = Math.floor(now / 3_600_000);
		this.sql.exec(
			"INSERT INTO playback (hour, source, ok, fail) VALUES (?, ?, ?, ?) ON CONFLICT (hour, source) DO UPDATE SET ok = ok + excluded.ok, fail = fail + excluded.fail",
			hour, source, ok ? 1 : 0, ok ? 0 : 1,
		);
		this.sql.exec("DELETE FROM playback WHERE hour < ?", hour - 48);
		return true;
	}

	/** Totals for the last 24 hours. */
	playback(): Record<ReportSource, { ok: number; fail: number }> {
		const out = Object.fromEntries(REPORT_SOURCES.map((s) => [s, { ok: 0, fail: 0 }])) as Record<ReportSource, { ok: number; fail: number }>;
		const rows = this.sql.exec<{ source: ReportSource; ok: number; fail: number }>("SELECT source, SUM(ok) AS ok, SUM(fail) AS fail FROM playback WHERE hour > ? GROUP BY source", Math.floor(Date.now() / 3_600_000) - 24).toArray();
		for (const r of rows) if (out[r.source]) out[r.source] = { ok: r.ok, fail: r.fail };
		return out;
	}

	stats(): { used: number; next: number; size: number } {
		const used = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM slots").toArray()[0]?.n ?? 0;
		const next = this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'next'").toArray()[0]?.v ?? 0;
		return { used, next, size: POOL_SIZE };
	}
}
