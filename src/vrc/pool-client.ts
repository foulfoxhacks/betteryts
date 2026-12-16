// How Worker code reaches the VRChat URL pool (src/vrc/pool.ts).

import type { VrcPool } from "./pool.ts";

/** One global pool instance; the binding names the Worker by string, so type it explicitly. */
export function pool(env: Env) {
	return (env.VRC_POOL as unknown as DurableObjectNamespace<VrcPool>).getByName("pool-v1");
}

/**
 * Calls the pool, once more on a fresh stub if that fails: a deploy resets the Durable Object, which
 * breaks calls in flight. Only for calls that are safe to repeat (lookup, and assign: same key, same slot).
 */
export async function withPool<T>(env: Env, call: (p: ReturnType<typeof pool>) => Promise<T>): Promise<T> {
	try {
		return await call(pool(env));
	} catch (err) {
		// Cloudflare: never retry an overloaded object, it only adds load.
		if ((err as { overloaded?: boolean } | null)?.overloaded) throw err;
		console.warn("vrc pool call failed, retrying once", err);
		return await call(pool(env));
	}
}
