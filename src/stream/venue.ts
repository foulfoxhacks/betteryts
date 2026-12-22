// BetterYTS Stream world link ("venue"): connects a VRChat world to a stream session. One Durable
// Object per venue name, for example "mellozone".
//
// A world bakes https://yts.foulfoxhacks.dev/vrc/live/<name> at edit time (Udon can't build URLs), so
// the name stays fixed while the owner points it at each new stream session. The object:
//   - keeps the last chat lines for the world's stream screen,
//   - reads a Twitch channel's chat itself (anonymous, read-only) when one is set,
//   - accepts chat from bots over a WebSocket or HTTP (Streamer.bot, Discord or YouTube bots…),
//   - turns chat commands (!play, !sr, !video, !np, !queue, !skip, !wrong) into stream requests,
//   - gives every waiting request its own pool slot, so a world can play it, and learns from the
//     slot's link being loaded (src/vrc/handlers.ts) that the request started.
//
// Credentials: one venue key (shown once, stored hashed). Bots send it in their first WebSocket
// message or in the X-Venue-Key header, never in a URL. Nothing secret is ever put in a world.

import { DurableObject } from "cloudflare:workers";

import { PLATFORMS, type Platform, type SongRequestEvent } from "./contracts.ts";
import { type Resolution, resolveMedia } from "./resolve.ts";
import { randomToken, sha256, type StreamSession } from "./session.ts";
import { takeToken, type Bucket } from "../rooms/protocol.ts";
import type { ClientOptions } from "../lib/types.ts";
import type { VrcPool } from "../vrc/pool.ts";
import { answer, DISCORD_KEY_RE, type Members, nameCode, signedByDiscord } from "./whitelist.ts";

export const VENUE_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;
export const TWITCH_RE = /^[a-z0-9_]{3,25}$/;
export const CHAT_KEEP = 60;
export const CHAT_MAX = 300;
/** Twitch chat stays connected this long after the world last asked for the feed (when no session is live). */
export const IDLE_MS = 10 * 60_000;
export const INVITE_RE = /^[A-Za-z0-9-]{2,32}$/;
/** Discord is asked at most this often, however many worlds are open. */
export const COUNTS_MS = 5 * 60_000;
/** After this long without an answer the numbers are left out rather than shown as current. */
export const COUNTS_OLD_MS = 6 * 60 * 60_000;
const FEED_CACHE_MS = 2_000;
const SESSION_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;

export interface ChatLine {
	/** Platform message ID when there is one: repeats are dropped. */
	id?: string;
	platform: Platform;
	user: string;
	userId?: string;
	text: string;
	color?: string;
	/** A moderator or the streamer (decided by the source: Twitch badges, or the bot that sent it). */
	mod?: boolean;
}

interface Meta {
	name: string;
	keyHash: string;
	session: string | null;
	twitch: string | null;
	/** Read !play and friends from Twitch chat (off = show the chat only). */
	twitchCommands: boolean;
	created: number;
	lastPoll: number;
	/** Discord invite code whose public member counts the community wall shows. */
	discord?: string | null;
	announcement?: string;
	events?: CommunityEvent[];
	/** The community Discord app's public key: its slash commands keep the verified list (whitelist.ts). */
	discordApp?: string | null;
	/** Scrambles the names the world reads; made once. */
	salt?: string;
}

export interface CommunityEvent {
	when: string;
	name: string;
}

export interface VenueSettings {
	session?: string | null;
	twitch?: string | null;
	twitchCommands?: boolean;
	discord?: string | null;
	announcement?: string;
	events?: CommunityEvent[];
	discordApp?: string | null;
}

type ChatRow = { seq: number; at: number; platform: string; user: string; text: string; color: string; system: number };

type Fail = { ok: false; code: string; message: string; status: number };
const fail = (code: string, message: string, status = 400): Fail => ({ ok: false, code, message, status });
const isFail = (v: unknown): v is Fail => !!v && typeof v === "object" && (v as { ok?: unknown }).ok === false;

/** Text the world may show: no rich-text tags, no control characters, bounded. */
export function worldText(s: string, max = CHAT_MAX): string {
	return s
		.replace(/[\u0000-\u001f\u007f]/gu, " ")
		.replace(/</g, "(")
		.replace(/>/g, ")")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

const COLOR_RE = /^#[0-9a-f]{6}$/i;

// ---- Twitch IRC (read-only, anonymous) ----------------------------------------------------------

export interface IrcMessage {
	tags: Record<string, string>;
	prefix: string;
	command: string;
	params: string[];
}

/** One IRC line with IRCv3 tags: "@a=b;c=d :nick!user@host PRIVMSG #chan :text". */
export function parseIrc(line: string): IrcMessage | null {
	let rest = line.replace(/\r?\n$/, "");
	if (!rest) return null;
	const tags: Record<string, string> = {};
	if (rest.startsWith("@")) {
		const sp = rest.indexOf(" ");
		if (sp < 0) return null;
		for (const part of rest.slice(1, sp).split(";")) {
			const eq = part.indexOf("=");
			const k = eq < 0 ? part : part.slice(0, eq);
			const v = eq < 0 ? "" : part.slice(eq + 1).replace(/\\s/g, " ").replace(/\\:/g, ";").replace(/\\\\/g, "\\");
			if (k) tags[k] = v;
		}
		rest = rest.slice(sp + 1);
	}
	let prefix = "";
	if (rest.startsWith(":")) {
		const sp = rest.indexOf(" ");
		if (sp < 0) return null;
		prefix = rest.slice(1, sp);
		rest = rest.slice(sp + 1);
	}
	const params: string[] = [];
	const trail = rest.indexOf(" :");
	const head = trail >= 0 ? rest.slice(0, trail) : rest;
	const words = head.split(" ").filter(Boolean);
	const command = words.shift() ?? "";
	params.push(...words);
	if (trail >= 0) params.push(rest.slice(trail + 2));
	return command ? { tags, prefix, command: command.toUpperCase(), params } : null;
}

/** A Twitch PRIVMSG as a chat line, or null for anything else. */
export function twitchLine(m: IrcMessage): ChatLine | null {
	if (m.command !== "PRIVMSG" || m.params.length < 2) return null;
	const login = m.prefix.split("!")[0] ?? "";
	const badges = m.tags.badges ?? "";
	return {
		id: m.tags.id || undefined,
		platform: "twitch",
		user: m.tags["display-name"] || login,
		userId: login,
		text: m.params[1].startsWith("\u0001ACTION ") ? m.params[1].slice(8).replace(/\u0001$/, "") : m.params[1],
		color: COLOR_RE.test(m.tags.color ?? "") ? m.tags.color : undefined,
		mod: m.tags.mod === "1" || /(^|,)(broadcaster|moderator)\//.test(badges),
	};
}

// ---- chat commands ------------------------------------------------------------------------------

export type ChatCommand = { kind: "request"; type: "song" | "video"; query: string } | { kind: "nowPlaying" } | { kind: "queue" } | { kind: "skip" } | { kind: "withdraw" };

const REQUEST_NAMES = new Set(["play", "sr", "song", "request", "songrequest"]);

/** `!play <song, YouTube link or Spotify track link>` and friends. `extra` is the session's own request command. */
export function parseChatCommand(text: string, extra = "sr"): ChatCommand | null {
	const m = /^!([a-z0-9_-]{1,20})(?:\s+([\s\S]*))?$/i.exec(text.trim());
	if (!m) return null;
	const name = m[1].toLowerCase();
	const query = (m[2] ?? "").trim();
	if (REQUEST_NAMES.has(name) || name === extra.toLowerCase()) return { kind: "request", type: "song", query };
	if (name === "video") return { kind: "request", type: "video", query };
	if (name === "np" || name === "nowplaying" || name === "song?") return { kind: "nowPlaying" };
	if (name === "queue" || name === "q") return { kind: "queue" };
	if (name === "skip") return { kind: "skip" };
	if (name === "wrong" || name === "undo" || name === "remove") return { kind: "withdraw" };
	return null;
}

// ---- the object ---------------------------------------------------------------------------------

type SessionNs = { getByName(name: string): StreamSession };
type PoolNs = { getByName(name: string): VrcPool };

export class StreamVenue extends DurableObject<Env> {
	private irc: WebSocket | null = null;
	private ircChannel = "";
	private ircBuffer = "";
	private ircOpening: Promise<void> | null = null;
	/** The connection attempt the last feed read started (tests wait on it). */
	protected twitchStarting: Promise<void> = Promise.resolve();
	private feedCache: { at: number; body: unknown } | null = null;
	private buckets = new Map<WebSocket, Bucket>();
	private countsAsked = 0;
	private countsAsking: Promise<void> | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = this.ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS chat (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, platform TEXT NOT NULL, user TEXT NOT NULL, text TEXT NOT NULL, color TEXT NOT NULL, system INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS members (discord TEXT PRIMARY KEY, vrc TEXT NOT NULL, verified INTEGER NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS counts (invite TEXT PRIMARY KEY, at INTEGER NOT NULL, members INTEGER NOT NULL, online INTEGER NOT NULL)");
	}

	private meta(): Meta | null {
		const row = this.ctx.storage.sql.exec<{ data: string }>("SELECT data FROM meta WHERE id=1").toArray()[0];
		return row ? (JSON.parse(row.data) as Meta) : null;
	}
	private saveMeta(m: Meta) {
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES(1, ?)", JSON.stringify(m));
		this.feedCache = null;
	}
	private sessions(): SessionNs {
		return (this.env as unknown as { STREAM: SessionNs }).STREAM;
	}
	private pool(): VrcPool {
		return (this.env as unknown as { VRC_POOL: PoolNs }).VRC_POOL.getByName("pool-v1");
	}
	private opts(): ClientOptions {
		const e = this.env as unknown as Record<string, string | undefined>;
		return { hl: e.DEFAULT_HL || "en", gl: e.DEFAULT_GL || "US", clientVersion: e.YT_CLIENT_VERSION || "2.20251114.01.00" };
	}

	// ---- owner ----------------------------------------------------------------------------------

	/** First call creates the venue and returns its key once. Later calls must show that key. */
	async claim(name: string, keyHash: string): Promise<{ ok: true; created: boolean; key?: string } | Fail> {
		const m = this.meta();
		if (m) return keyHash && keyHash === m.keyHash ? { ok: true, created: false } : fail("taken", "This world name is taken. Send its venue key in X-Venue-Key.", 403);
		const key = randomToken();
		this.saveMeta({ name, keyHash: await sha256(key), session: null, twitch: null, twitchCommands: true, created: Date.now(), lastPoll: 0 });
		return { ok: true, created: true, key };
	}

	async authorized(keyHash: string): Promise<boolean> {
		const m = this.meta();
		return !!m && !!keyHash && keyHash === m.keyHash;
	}

	/** Settings (key already checked by the route). `session` was checked against its owner token there too. */
	async configure(body: VenueSettings) {
		const m = this.meta();
		if (!m) return fail("not_found", "Unknown world name.", 404);
		if (body.session !== undefined) m.session = body.session && SESSION_CODE_RE.test(body.session) ? body.session : null;
		if (body.twitch !== undefined) m.twitch = body.twitch && TWITCH_RE.test(body.twitch.toLowerCase()) ? body.twitch.toLowerCase() : null;
		if (body.twitchCommands !== undefined) m.twitchCommands = body.twitchCommands;
		if (body.discord !== undefined) {
			m.discord = body.discord && INVITE_RE.test(body.discord) ? body.discord : null;
			this.countsAsked = 0;
			this.ctx.storage.sql.exec("DELETE FROM counts WHERE invite <> ?", m.discord ?? "");
		}
		if (body.discordApp !== undefined) m.discordApp = body.discordApp && DISCORD_KEY_RE.test(body.discordApp.toLowerCase()) ? body.discordApp.toLowerCase() : null;
		if (body.announcement !== undefined) m.announcement = worldText(body.announcement, 160);
		if (body.events !== undefined) m.events = body.events.slice(0, 4).map((e) => ({ when: worldText(e.when, 40), name: worldText(e.name, 100) }));
		this.saveMeta(m);
		if (body.session !== undefined) this.system(m.session ? "A new stream is linked. Requests are open when the streamer says so." : "The stream link was removed.");
		await this.keepTwitch(m);
		return this.status();
	}

	status() {
		const m = this.meta();
		if (!m) return fail("not_found", "Unknown world name.", 404);
		return {
			ok: true as const,
			name: m.name,
			session: m.session,
			twitch: m.twitch,
			twitchCommands: m.twitchCommands,
			twitchConnected: !!this.irc,
			discord: m.discord ?? null,
			discordApp: m.discordApp ?? null,
			announcement: m.announcement ?? "",
			events: m.events ?? [],
			worldSeen: m.lastPoll || null,
			bots: (this.ctx.getWebSockets?.("bot") ?? []).filter((ws) => (ws.deserializeAttachment() as { authed?: boolean } | null)?.authed).length,
		};
	}

	// ---- chat -----------------------------------------------------------------------------------

	private addChat(platform: string, user: string, text: string, color: string, system: boolean): number {
		const sql = this.ctx.storage.sql;
		sql.exec("INSERT INTO chat (at, platform, user, text, color, system) VALUES (?,?,?,?,?,?)", Date.now(), platform, worldText(user, 40), worldText(text), color, system ? 1 : 0);
		const seq = sql.exec<{ s: number }>("SELECT max(seq) AS s FROM chat").one().s;
		sql.exec("DELETE FROM chat WHERE seq <= ?", seq - CHAT_KEEP);
		this.feedCache = null;
		return seq;
	}

	/** A line from the world link itself (request results, skips). Also sent to bots so they can say it in chat. */
	private system(text: string) {
		this.addChat("system", "Mello", text, "", true);
		this.broadcast({ type: "reply", text });
	}

	private broadcast(event: Record<string, unknown>) {
		const data = JSON.stringify(event);
		for (const ws of (this.ctx.getWebSockets?.("bot") ?? [])) {
			if (!(ws.deserializeAttachment() as { authed?: boolean } | null)?.authed) continue;
			try {
				ws.send(data);
			} catch {
				// closing socket
			}
		}
	}

	/**
	 * One chat line from any source. Stored for the world, then read as a command when it is one.
	 * Returns what was said back (also stored and sent to bots).
	 */
	async chat(line: ChatLine, commands = true): Promise<{ ok: true; reply: string | null; duplicate?: boolean } | Fail> {
		const m = this.meta();
		if (!m) return fail("not_found", "Unknown world name.", 404);
		const text = typeof line.text === "string" ? line.text.trim().slice(0, 500) : "";
		const user = typeof line.user === "string" ? line.user.trim().replace(/^@/, "").slice(0, 40) : "";
		if (!text || !user) return fail("invalid_input", "user and text are required.");
		const platform: Platform = PLATFORMS.includes(line.platform) ? line.platform : "local";
		if (line.id) {
			const id = `${platform}:${String(line.id).slice(0, 100)}`;
			const sql = this.ctx.storage.sql;
			if (sql.exec("SELECT 1 FROM seen WHERE id=?", id).toArray().length) return { ok: true, reply: null, duplicate: true };
			sql.exec("INSERT INTO seen VALUES (?,?)", id, Date.now());
			sql.exec("DELETE FROM seen WHERE at < ?", Date.now() - 10 * 60_000);
		}
		this.addChat(platform, user, text, line.color && COLOR_RE.test(line.color) ? line.color : "", false);
		if (!commands) return { ok: true, reply: null };
		const reply = await this.command(m, { ...line, platform, user, text });
		if (reply) this.system(reply);
		return { ok: true, reply };
	}

	private async command(m: Meta, line: ChatLine): Promise<string | null> {
		const cmd = parseChatCommand(line.text);
		if (!cmd) return null;
		if (!m.session) return cmd.kind === "request" ? `@${line.user} requests aren't open: no stream is linked to this world.` : null;
		const stub = this.sessions().getByName(m.session);
		const name = m.name;
		switch (cmd.kind) {
			case "request": {
				if (!cmd.query) return `@${line.user} type !play and a song name, a YouTube link or a Spotify track link.`;
				const event: SongRequestEvent = {
					schemaVersion: "1",
					eventId: `venue-${line.platform}-${line.id ? String(line.id).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80) : crypto.randomUUID()}`,
					eventType: "song_request.submitted",
					source: { platform: line.platform },
					actor: { platformUserId: (line.userId || line.user).slice(0, 100), displayName: line.user },
					request: { input: cmd.query.slice(0, 512), inputType: "text", kind: cmd.type },
					occurredAt: new Date().toISOString(),
				};
				// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
				const first = await stub.venueIntake(name, event);
				if (isFail(first)) return `@${line.user} ${first.message}`;
				let receipt: { message?: string; state?: string; media?: { title: string } | null; ahead?: number | null } = first;
				if (first.state === "resolving") {
					let resolution;
					try {
						resolution = await this.resolve(event.request.input);
					} catch {
						resolution = { status: "error" as const, message: "The song lookup failed. Nothing was queued; try again." };
					}
					const settled = await stub.settle(first.id, resolution);
					if (isFail(settled)) return `@${line.user} ${settled.message}`;
					receipt = settled;
				}
				this.feedCache = null;
				if (receipt.state === "queued" && receipt.media) return `@${line.user} added: ${receipt.media.title}${typeof receipt.ahead === "number" ? ` (#${receipt.ahead + 1} in line)` : ""}`;
				return receipt.message ? (receipt.message.startsWith("@") ? receipt.message : `@${line.user} ${receipt.message}`) : null;
			}
			case "nowPlaying": {
				// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
				const feed = await stub.venueFeed(name);
				if (isFail(feed)) return null;
				return feed.current ? `Now playing: ${feed.current.media.title} (asked for by ${feed.current.requester})` : "Nothing from the request queue is playing.";
			}
			case "queue": {
				// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
				const feed = await stub.venueFeed(name);
				if (isFail(feed)) return null;
				if (!feed.upcoming.length) return feed.accepting ? `The queue is empty. Type ${feed.command} and a song.` : "The queue is empty and requests are closed.";
				return `${feed.upcoming.length} waiting. Next: ${feed.upcoming[0].media.title} (${feed.upcoming[0].requester})`;
			}
			case "skip": {
				if (!line.mod) return null; // viewers can't skip; say nothing so chat isn't spammed
				// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
				const r = await stub.venueSkip(name, line.user);
				this.feedCache = null;
				return isFail(r) ? r.message : `Skipped: ${r.title}`;
			}
			case "withdraw": {
				// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
				const r = await stub.venueWithdraw(name, line.platform, line.userId || line.user);
				this.feedCache = null;
				return isFail(r) ? `@${line.user} ${r.message}` : `@${line.user} removed: ${r.title}`;
			}
		}
	}

	/** Song lookup. Tests replace this. */
	protected resolve(input: string): Promise<Resolution> {
		return resolveMedia(input, this.opts());
	}

	// ---- the world --------------------------------------------------------------------------------

	/** What /vrc/live/<name> answers. Every request that may play gets its own pool slot. */
	async feed() {
		const m = this.meta();
		if (!m) return { v: 1, ok: false, linked: false, message: "This world name isn't set up yet.", chat: [] };
		const now = Date.now();
		if (now - m.lastPoll > 30_000) {
			m.lastPoll = now;
			this.saveMeta(m);
		}
		// Never make the world wait for Twitch: connect alongside the answer.
		if (m.twitch && !this.irc && !this.ircOpening) this.twitchStarting = this.keepTwitch(m).catch(() => {});
		if (this.feedCache && now - this.feedCache.at < FEED_CACHE_MS) return this.feedCache.body;
		const chat = this.ctx.storage.sql
			.exec<ChatRow>("SELECT * FROM chat ORDER BY seq DESC LIMIT 25")
			.toArray()
			.reverse()
			.map((r) => ({ n: r.seq, u: r.user, t: r.text, c: r.color, p: r.platform, s: r.system }));
		let body: Record<string, unknown> = { v: 1, ok: true, linked: false, live: false, accepting: false, message: "No stream is linked to this world right now.", now: null, next: [], shout: null, chat };
		if (m.session) {
			// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
			const f = await this.sessions().getByName(m.session).venueFeed(m.name);
			if (isFail(f)) {
				body.message = "The linked stream has ended.";
			} else {
				const items = [f.current, ...f.upcoming].filter((x) => x !== null);
				const slots = items.length ? await this.pool().assign(items.map((x) => ({ kind: "video" as const, key: `live:${m.name}:${x.id}`, payload: x.media.id }))) : [];
				const entry = (x: (typeof items)[number], i: number) => ({ slot: slots[i], id: x.id, title: worldText(x.media.title, 120), by: worldText(x.requester, 40), from: x.platform, len: x.media.durationSeconds ?? 0 });
				body = {
					v: 1,
					ok: true,
					linked: true,
					live: f.live,
					accepting: f.accepting,
					command: f.command,
					rev: f.revision,
					message: !f.live ? "The linked stream has ended." : f.accepting ? `Requests are open: type ${f.command} and a song in chat.` : "Requests are paused.",
					now: f.current ? entry(f.current, 0) : null,
					next: f.upcoming.map((x, i) => entry(x, i + (f.current ? 1 : 0))),
					shout: f.shoutout ? { text: worldText(f.shoutout.text, 200), by: worldText(f.shoutout.requester, 40) } : null,
					chat,
				};
			}
		}
		this.feedCache = { at: now, body };
		return body;
	}

	/**
	 * What /vrc/community/<name> answers, for the community wall. Member counts come from Discord's
	 * public invite data; "members" and "online" are left out when there is no recent real answer.
	 */
	async community() {
		const m = this.meta();
		if (!m) return { v: 1, ok: false, message: "This world name isn't set up yet." };
		const now = Date.now();
		if (m.discord && now - this.countsAsked >= COUNTS_MS) {
			this.countsAsked = now;
			this.countsAsking = this.refreshCounts(m.discord, now).finally(() => (this.countsAsking = null));
		}
		if (this.countsAsking) await this.countsAsking;
		const c = m.discord ? this.ctx.storage.sql.exec<{ at: number; members: number; online: number }>("SELECT at, members, online FROM counts WHERE invite=?", m.discord).toArray()[0] : undefined;
		const fresh = c && now - c.at < COUNTS_OLD_MS ? c : undefined;
		return {
			v: 1,
			ok: true,
			...(fresh ? { members: fresh.members, online: fresh.online, updated: `${new Date(fresh.at).toISOString().slice(0, 16).replace("T", " ")} UTC` } : {}),
			message: !m.discord ? "Member numbers aren't connected." : fresh ? "" : "Discord's member numbers are unavailable right now.",
			announcement: m.announcement ?? "",
			events: m.events ?? [],
		};
	}

	/** A Discord slash command, as Discord sent it. Refused unless signed with this world's app key. */
	async discordInteraction(body: string, signature: string, timestamp: string): Promise<{ status: number; body: unknown }> {
		const m = this.meta();
		if (!m?.discordApp) return { status: 404, body: { error: "This world has no Discord app linked." } };
		if (!(await signedByDiscord(m.discordApp, signature, timestamp, body))) return { status: 401, body: { error: "Bad signature." } };
		let it: unknown;
		try {
			it = JSON.parse(body);
		} catch {
			return { status: 400, body: { error: "Bad JSON." } };
		}
		return { status: 200, body: answer(it as Parameters<typeof answer>[0], this.members()) };
	}

	private members(): Members {
		const sql = this.ctx.storage.sql;
		return {
			link: (id, vrc) => {
				const was = sql.exec<{ vrc: string }>("SELECT vrc FROM members WHERE discord=?", id).toArray()[0];
				if (was?.vrc === vrc) return "same";
				sql.exec("INSERT OR REPLACE INTO members VALUES (?,?,0,'',?)", id, vrc, Date.now());
				return was ? "changed" : "new";
			},
			verify: (id, by, on) => {
				const row = sql.exec<{ vrc: string }>("SELECT vrc FROM members WHERE discord=?", id).toArray()[0];
				if (!row) return null;
				sql.exec("UPDATE members SET verified=?, by=?, at=? WHERE discord=?", on ? 1 : 0, by.slice(0, 40), Date.now(), id);
				return row.vrc;
			},
			count: () => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE verified=1").one().n,
		};
	}

	/** What /vrc/whitelist/<name> answers: the salt and a code per verified name, never the names. */
	whitelist() {
		const m = this.meta();
		if (!m) return { v: 1, ok: false, message: "Unknown world link." };
		if (!m.salt) {
			m.salt = randomToken().slice(0, 16);
			this.saveMeta(m);
		}
		const salt = m.salt;
		const codes = this.ctx.storage.sql.exec<{ vrc: string }>("SELECT vrc FROM members WHERE verified=1").toArray().map((r) => nameCode(salt, r.vrc));
		return { v: 1, ok: true, salt, codes };
	}

	private async refreshCounts(invite: string, now: number): Promise<void> {
		try {
			const got = await this.discordCounts(invite);
			if (got) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO counts VALUES (?,?,?,?)", invite, now, got.members, got.online);
		} catch (err) {
			console.warn(JSON.stringify({ event: "venue_discord_failed", error: err instanceof Error ? err.name : "unknown" }));
		}
	}

	/** Discord's public invite data: no bot and no token. Null when the invite is invalid or expired. Tests replace this. */
	protected async discordCounts(invite: string): Promise<{ members: number; online: number } | null> {
		const res = await fetch(`https://discord.com/api/v10/invites/${invite}?with_counts=true`, { headers: { "User-Agent": "BetterYTS (https://yts.foulfoxhacks.dev, 1)" }, signal: AbortSignal.timeout(6_000) });
		if (!res.ok) {
			console.warn(JSON.stringify({ event: "venue_discord_refused", status: res.status }));
			await res.body?.cancel();
			return null;
		}
		const d = (await res.json()) as { approximate_member_count?: unknown; approximate_presence_count?: unknown };
		const members = d.approximate_member_count;
		const online = d.approximate_presence_count;
		return typeof members === "number" && typeof online === "number" ? { members, online } : null;
	}

	/** A world loaded a request's link (src/vrc/handlers.ts): that request is now playing. */
	async started(requestId: string) {
		const m = this.meta();
		if (!m?.session) return fail("not_linked", "No stream is linked.", 404);
		// rpc-compat: StreamVenue only exists from this deploy on, so nothing calls this before the session code is live; a call during the switch-over fails into "link unavailable".
		const r = await this.sessions().getByName(m.session).venueStarted(m.name, requestId);
		if (!isFail(r) && r.changed) {
			this.feedCache = null;
			const f = await this.feed();
			const now = (f as { now?: { title: string; by: string } | null }).now;
			if (now) this.broadcast({ type: "now", title: now.title, by: now.by });
		}
		return r;
	}

	// ---- bots: WebSocket (hibernating) --------------------------------------------------------------

	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
		const pair = new WebSocketPair();
		this.ctx.acceptWebSocket(pair[1], ["bot"]);
		pair[1].serializeAttachment({ authed: false, at: Date.now() });
		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		if (typeof raw !== "string" || raw.length > 4096) return ws.close(1009, "Message too large");
		let bucket = this.buckets.get(ws);
		if (!bucket) this.buckets.set(ws, (bucket = { tokens: 20, at: Date.now() }));
		if (!takeToken(bucket, Date.now(), 20, 5)) return ws.send(JSON.stringify({ type: "error", code: "rate_limited", message: "Slow down: at most 5 messages a second." }));
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(raw);
		} catch {
			return ws.send(JSON.stringify({ type: "error", code: "invalid_json", message: "Send JSON." }));
		}
		const state = (ws.deserializeAttachment() as { authed?: boolean } | null) ?? {};
		if (!state.authed) {
			if (msg.type !== "auth" || typeof msg.key !== "string" || !/^[a-f0-9]{64}$/.test(msg.key) || !(await this.authorized(await sha256(msg.key)))) {
				return ws.close(1008, "Send {\"type\":\"auth\",\"key\":\"<venue key>\"} first");
			}
			ws.serializeAttachment({ authed: true, at: Date.now() });
			return ws.send(JSON.stringify({ type: "ready", ...this.status() }));
		}
		if (msg.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
		if (msg.type === "chat") {
			const r = await this.chat({
				id: typeof msg.id === "string" || typeof msg.id === "number" ? String(msg.id) : undefined,
				platform: msg.platform as Platform,
				user: msg.user as string,
				userId: typeof msg.userId === "string" ? msg.userId : undefined,
				text: msg.text as string,
				color: typeof msg.color === "string" ? msg.color : undefined,
				mod: msg.mod === true,
			}, msg.commands !== false);
			return ws.send(JSON.stringify(isFail(r) ? { type: "error", code: r.code, message: r.message, to: msg.id ?? null } : { type: "ack", to: msg.id ?? null, reply: r.reply }));
		}
		ws.send(JSON.stringify({ type: "error", code: "unknown_type", message: "type must be auth, chat or ping." }));
	}

	async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		this.buckets.delete(ws);
		try {
			ws.close(code === 1005 ? 1000 : code);
		} catch {
			// already closed
		}
	}

	// ---- Twitch chat ------------------------------------------------------------------------------

	/** Twitch stays connected while a world has asked for the feed in the last IDLE_MS. */
	private wantsTwitch(m: Meta): boolean {
		return !!m.twitch && Date.now() - m.lastPoll < IDLE_MS;
	}

	private async keepTwitch(m: Meta) {
		if (!this.wantsTwitch(m)) {
			this.closeIrc();
			return;
		}
		if (this.irc && this.ircChannel === m.twitch) return;
		if (this.ircOpening) return this.ircOpening;
		this.closeIrc();
		this.ircOpening = this.openIrc(m.twitch as string).finally(() => (this.ircOpening = null));
		await this.ircOpening;
		await this.ctx.storage.setAlarm?.(Date.now() + 60_000);
	}

	async alarm() {
		const m = this.meta();
		if (!m) return;
		await this.keepTwitch(m);
		if (this.wantsTwitch(m)) await this.ctx.storage.setAlarm?.(Date.now() + 60_000);
	}

	private closeIrc() {
		if (!this.irc) return;
		try {
			this.irc.close(1000, "done");
		} catch {
			// already closed
		}
		this.irc = null;
		this.ircChannel = "";
	}

	/** Opens the socket. Tests replace this. */
	protected async twitchSocket(): Promise<WebSocket | null> {
		// A time limit on connecting only: an abort signal on the fetch would also cut the open socket.
		let timer = 0 as unknown as ReturnType<typeof setTimeout>;
		const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), 10_000)));
		const res = await Promise.race([fetch("https://irc-ws.chat.twitch.tv/", { headers: { Upgrade: "websocket" } }), late]).finally(() => clearTimeout(timer));
		const ws = res?.webSocket;
		if (!ws) return null;
		ws.accept();
		return ws;
	}

	private async openIrc(channel: string) {
		let ws: WebSocket | null;
		try {
			ws = await this.twitchSocket();
		} catch (err) {
			console.warn(JSON.stringify({ event: "venue_twitch_connect_failed", error: err instanceof Error ? err.message : "unknown" }));
			return;
		}
		if (!ws) return;
		this.irc = ws;
		this.ircChannel = channel;
		this.ircBuffer = "";
		ws.addEventListener("message", (e: MessageEvent) => {
			if (typeof e.data === "string") void this.ircData(e.data);
		});
		ws.addEventListener("close", (e: CloseEvent) => {
			console.warn(JSON.stringify({ event: "venue_twitch_closed", code: e.code, reason: e.reason }));
			if (this.irc === ws) {
				this.irc = null;
				this.ircChannel = "";
				// Dropped, not closed by us: try again soon rather than at the next minute.
				void this.ctx.storage.setAlarm?.(Date.now() + 5_000);
			}
		});
		// Anonymous read-only login: Twitch allows "justinfan" names without a password.
		ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
		ws.send("PASS SCHMOOPIIE");
		ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);
		ws.send(`JOIN #${channel}`);
	}

	/** Raw socket data: may hold several lines, or part of one. */
	async ircData(data: string) {
		this.ircBuffer += data;
		const lines = this.ircBuffer.split("\r\n");
		this.ircBuffer = lines.pop() ?? "";
		if (this.ircBuffer.length > 16_384) this.ircBuffer = "";
		for (const raw of lines) {
			const msg = parseIrc(raw);
			if (!msg) continue;
			if (msg.command === "PING") {
				this.irc?.send(`PONG :${msg.params[0] ?? "tmi.twitch.tv"}`);
				continue;
			}
			if (msg.command === "RECONNECT") {
				const m = this.meta();
				this.closeIrc();
				if (m) await this.keepTwitch(m);
				continue;
			}
			const line = twitchLine(msg);
			if (line) await this.chat(line, this.meta()?.twitchCommands ?? false);
		}
	}
}
