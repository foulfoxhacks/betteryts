// Shared contract checks for live diagnostics; no network calls here.
export function requireCapacity(body) {
	const c = body?.capacity;
	if (body?.v !== 1 || body?.ok !== true || !c || c.size !== 20000 ||
		![c.used, c.free, c.recent60s, c.recent600s].every(n => Number.isInteger(n) && n >= 0) ||
		c.used + c.free !== c.size || c.recent60s > c.recent600s || c.recent600s > c.used) {
		throw new Error("Invalid pool capacity snapshot");
	}
	const out = { size: c.size, used: c.used, free: c.free, recent60s: c.recent60s, recent600s: c.recent600s };
	// Optional (newer Workers): how long slots last once the pool is full; null while slots are still free.
	if ("lifetimeSeconds" in c) {
		const l = c.lifetimeSeconds;
		if (c.free > 0 ? l !== null : !(Number.isInteger(l) && l >= 0)) throw new Error("Invalid pool capacity snapshot");
		out.lifetimeSeconds = l;
	}
	return out;
}

export function requireNoStore(response) {
	if (!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get("cache-control") || "")) {
		throw new Error("Mutable slot response must be no-store");
	}
}

export function requireSlot(slot) {
	if (!Number.isInteger(slot) || slot < 0 || slot >= 20000) throw new Error("Invalid pool slot");
	return slot;
}

export async function requireSheet(response) {
	if (response.status !== 200) throw new Error("Thumbnail sheet HTTP " + response.status);
	requireNoStore(response);
	if (!/^image\/jpeg(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) {
		throw new Error("Thumbnail sheet must return JPEG");
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) {
		throw new Error("Thumbnail sheet missing JPEG markers");
	}
	return bytes.length;
}

/**
 * Reads one resolver comparison: the same video by its direct YouTube URL and through BetterYTS.
 * Only "redirect" points at BetterYTS; "resolver" fails without us being involved at all.
 */
export function classifyResolve(direct, redirected) {
	if (direct && redirected) return "ok";
	if (direct) return "redirect";
	return redirected ? "flaky" : "resolver";
}
