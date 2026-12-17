// The Music app's update manifest, kept by one Durable Object for the whole site.
//
// GitHub answers release downloads with 429 for about a minute at a time when a Worker's (shared) IP
// has asked too much. So phones never wait on GitHub: an alarm looks for a new release every ten
// minutes, or after a minute when GitHub refuses, and everyone gets the last good manifest.

import { DurableObject } from "cloudflare:workers";
import { lastMiss, manifest, type Manifest } from "./app-update.ts";

export const CHECK_MS = 10 * 60_000;
export const RETRY_MS = 75_000;

/** `manifest.apk.url` is a path here. `miss` says why the last check failed ("" when it didn't). */
export type AppManifest = { manifest: Manifest | null; miss: string };

export class AppRelease extends DurableObject {
	private checking: Promise<void> | null = null;

	async latestApp(): Promise<AppManifest> {
		const due = (await this.ctx.storage.get<number>("due")) ?? 0;
		const have = await this.ctx.storage.get<Manifest>("manifest");
		// The alarm does the checking; this covers the first request, and an alarm that never came.
		if (Date.now() >= due + (have ? CHECK_MS : 0)) await this.checkRelease();
		return {
			manifest: (await this.ctx.storage.get<Manifest>("manifest")) ?? null,
			miss: (await this.ctx.storage.get<string>("miss")) ?? "",
		};
	}

	async alarm(): Promise<void> {
		await this.checkRelease();
	}

	private checkRelease(): Promise<void> {
		return (this.checking ??= this.runCheck().finally(() => (this.checking = null)));
	}

	private async runCheck(): Promise<void> {
		const { storage } = this.ctx;
		let miss = "";
		const m = await manifest("", fetch, await storage.get<Manifest>("manifest")).catch((e: unknown) => ((miss = String(e).slice(0, 120)), null));
		if (m) await storage.put("manifest", m);
		else console.warn("app update: no manifest from GitHub", (miss ||= lastMiss));
		const due = Date.now() + (m ? CHECK_MS : RETRY_MS);
		await storage.put("miss", miss);
		await storage.put("due", due);
		await storage.setAlarm(due);
	}
}
