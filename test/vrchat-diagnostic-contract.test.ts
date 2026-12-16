import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyResolve, requireCapacity, requireNoStore, requireSlot, requireSheet } from "../scripts/vrchat-diagnostic-contract.mjs";

test("diagnostics: fully occupied ring is healthy, counters must be consistent", () => {
	const capacity = { size: 20000, used: 20000, free: 0, recent60s: 0, recent600s: 12 };
	assert.deepEqual(requireCapacity({ v: 1, ok: true, capacity }), capacity);
	for (const changes of [{ free: 1 }, { recent60s: 13 }, { recent600s: 20001 }, { recent60s: -1 }]) {
		assert.throws(() => requireCapacity({ v: 1, ok: true, capacity: { ...capacity, ...changes } }), /Invalid pool/);
	}
});

test("diagnostics: slot lifetime is reported once the pool is full", () => {
	const full = { size: 20000, used: 20000, free: 0, recent60s: 0, recent600s: 12, lifetimeSeconds: 86400 };
	assert.deepEqual(requireCapacity({ v: 1, ok: true, capacity: full }), full);
	const filling = { size: 20000, used: 5, free: 19995, recent60s: 0, recent600s: 5, lifetimeSeconds: null };
	assert.deepEqual(requireCapacity({ v: 1, ok: true, capacity: filling }), filling);
	for (const bad of [{ ...full, lifetimeSeconds: null }, { ...full, lifetimeSeconds: -1 }, { ...full, lifetimeSeconds: 1.5 }, { ...filling, lifetimeSeconds: 10 }]) {
		assert.throws(() => requireCapacity({ v: 1, ok: true, capacity: bad }), /Invalid pool/);
	}
});

test("diagnostics: pool bounds and exact no-store token", () => {
	assert.equal(requireSlot(0), 0);
	assert.equal(requireSlot(19999), 19999);
	for (const invalid of [-1, 20000, 1.5, "1", null]) assert.throws(() => requireSlot(invalid));
	requireNoStore(new Response(null, { headers: { "Cache-Control": "private, no-store" } }));
	assert.throws(() => requireNoStore(new Response(null, { headers: { "Cache-Control": "public, max-age=60" } })));
});

test("diagnostics: sheet rejects stale caching, HTML and truncated JPEG", async () => {
	const bytes = new Uint8Array([255, 216, 255, 217]);
	const headers = { "Content-Type": "image/jpeg", "Cache-Control": "no-store" };
	assert.equal(await requireSheet(new Response(bytes, { headers })), 4);
	await assert.rejects(requireSheet(new Response(bytes, { headers: { ...headers, "Cache-Control": "public" } })), /no-store/);
	await assert.rejects(requireSheet(new Response("<html>", { headers: { ...headers, "Content-Type": "text/html" } })), /JPEG/);
	await assert.rejects(requireSheet(new Response(new Uint8Array([255,216,0,0]), { headers })), /JPEG markers/);
});

test("diagnostics: a resolver failure is only blamed on BetterYTS when the direct URL works", () => {
	assert.equal(classifyResolve(true, true), "ok");
	assert.equal(classifyResolve(true, false), "redirect");
	assert.equal(classifyResolve(false, false), "resolver");
	assert.equal(classifyResolve(false, true), "flaky");
});
