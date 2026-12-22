// BetterYTS Stream world links: Twitch IRC parsing, chat commands, Spotify track matching, the
// venue Durable Object with a real session and pool (Node SQLite), the slot hook and the routes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { env } from "cloudflare:workers";
import { fakeClock, namespace } from "./support/do.ts";
import { parseTrackEmbed, spotifyTrackRef } from "../src/lib/spotify.ts";
import type { VideoItem } from "../src/lib/types.ts";
import type { MediaItem } from "../src/stream/contracts.ts";
import { DEFAULT_POLICY } from "../src/stream/policy.ts";
import { type Resolution, resolveMedia, type ResolverDeps } from "../src/stream/resolve.ts";
import { streamRoutes } from "../src/stream/routes.ts";
import { type Caller, sha256, StreamSession } from "../src/stream/session.ts";
import { CHAT_KEEP, parseChatCommand, parseIrc, StreamVenue, twitchLine, worldText } from "../src/stream/venue.ts";
import { liveStarted, vrcLive } from "../src/vrc/handlers.ts";
import { nameCode } from "../src/stream/whitelist.ts";
import { VrcPool } from "../src/vrc/pool.ts";

const OWNER: Caller = { scope: "owner", tokenId: "owner" };
const media = (id: string, title = `Song ${id}`): MediaItem => ({ provider: "youtube", id, title, creator: "Artist", durationSeconds: 200, thumbnail: "", live: false });

test("twitch: IRC lines with tags, badges, escapes and /me", () => {
	const m = parseIrc("@badge-info=;badges=moderator/1,subscriber/12;color=#1E90FF;display-name=Foxy\\sFox;id=abc-1;mod=1;user-id=42 :foxy!foxy@foxy.tmi.twitch.tv PRIVMSG #mellozone :!play lofi rain\r\n");
	assert.ok(m);
	assert.equal(m.command, "PRIVMSG");
	assert.deepEqual(m.params, ["#mellozone", "!play lofi rain"]);
	assert.equal(m.tags["display-name"], "Foxy Fox");
	const line = twitchLine(m);
	assert.deepEqual(line, { id: "abc-1", platform: "twitch", user: "Foxy Fox", userId: "foxy", text: "!play lofi rain", color: "#1E90FF", mod: true });
	const viewer = twitchLine(parseIrc("@badges=subscriber/1;color=;display-name=Pup;id=x :pup!pup@pup.tmi.twitch.tv PRIVMSG #c :\u0001ACTION waves\u0001") as never);
	assert.equal(viewer?.mod, false);
	assert.equal(viewer?.color, undefined);
	assert.equal(viewer?.text, "waves");
	const host = twitchLine(parseIrc("@badges=broadcaster/1;display-name=Sammy :sammy!s@s PRIVMSG #c :hi") as never);
	assert.equal(host?.mod, true, "the streamer counts as a moderator");
	assert.equal(parseIrc("PING :tmi.twitch.tv")?.command, "PING");
	assert.equal(twitchLine(parseIrc(":tmi.twitch.tv 001 justinfan1 :Welcome") as never), null);
	assert.equal(parseIrc(""), null);
});

test("chat commands: play, sr, video, np, queue, skip, wrong", () => {
	assert.deepEqual(parseChatCommand("!play Daft Punk - One More Time"), { kind: "request", type: "song", query: "Daft Punk - One More Time" });
	assert.deepEqual(parseChatCommand("!SR https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"), { kind: "request", type: "song", query: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" });
	assert.deepEqual(parseChatCommand("!video https://youtu.be/dQw4w9WgXcQ"), { kind: "request", type: "video", query: "https://youtu.be/dQw4w9WgXcQ" });
	assert.deepEqual(parseChatCommand("!tune x", "tune"), { kind: "request", type: "song", query: "x" }, "the session's own command works too");
	assert.deepEqual(parseChatCommand("!play"), { kind: "request", type: "song", query: "" });
	assert.equal(parseChatCommand("!np")?.kind, "nowPlaying");
	assert.equal(parseChatCommand("!queue")?.kind, "queue");
	assert.equal(parseChatCommand("!skip")?.kind, "skip");
	assert.equal(parseChatCommand("!wrong")?.kind, "withdraw");
	assert.equal(parseChatCommand("play this"), null);
	assert.equal(parseChatCommand("!dance"), null);
});

test("world text: no rich-text tags or control characters", () => {
	assert.equal(worldText("<color=red>hi</color>\n\tthere"), "(color=red)hi(/color) there");
	assert.equal(worldText("x".repeat(400)).length, 300);
});

test("spotify: track links and the embed page", () => {
	assert.equal(spotifyTrackRef("https://open.spotify.com/intl-de/track/4uLU6hMCjMI75M1A2tKUQC?si=1"), "4uLU6hMCjMI75M1A2tKUQC");
	assert.equal(spotifyTrackRef("spotify:track:4uLU6hMCjMI75M1A2tKUQC"), "4uLU6hMCjMI75M1A2tKUQC");
	assert.equal(spotifyTrackRef("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"), null);
	const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity: { type: "track", id: "4uLU6hMCjMI75M1A2tKUQC", name: "Never Gonna Give You Up", artists: [{ name: "Rick Astley" }], duration: 213560, isExplicit: false } } } } } })}</script>`;
	assert.deepEqual(parseTrackEmbed(page), { spotifyId: "4uLU6hMCjMI75M1A2tKUQC", title: "Never Gonna Give You Up", artists: ["Rick Astley"], durationMs: 213560, explicit: false });
	assert.throws(() => parseTrackEmbed("<html></html>"), /changed its page/);
});

test("resolve: a Spotify track plays its best YouTube match, never a poor one", async () => {
	const video = (id: string, title: string, channel: string, seconds: number) => ({ type: "video", id, title, channel: { name: channel }, durationSeconds: seconds, isShort: false, live: false, upcoming: false }) as unknown as VideoItem;
	let searched = "";
	const deps = (results: VideoItem[]): ResolverDeps => ({
		search: (async (q: string) => {
			searched = q;
			return { results };
		}) as never,
		videoDetails: (async () => {
			throw new Error("not used");
		}) as never,
		spotifyTrack: async () => ({ spotifyId: "4uLU6hMCjMI75M1A2tKUQC", title: "Never Gonna Give You Up", artists: ["Rick Astley"], durationMs: 213560, explicit: false }),
	});
	const opts = { hl: "en", gl: "US", clientVersion: "x" };
	const link = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";
	const good = (await resolveMedia(link, opts, deps([video("aaaaaaaaaaa", "Never Gonna Give You Up (Live)", "Fan", 300), video("bbbbbbbbbbb", "Never Gonna Give You Up", "Rick Astley - Topic", 214)]))) as { status: string; media: MediaItem };
	assert.equal(searched, "Rick Astley Never Gonna Give You Up");
	assert.equal(good.status, "resolved");
	assert.equal(good.media.id, "bbbbbbbbbbb", "the official upload of the right length wins over a live version");
	const poor = await resolveMedia(link, opts, deps([video("ccccccccccc", "Cooking pasta tutorial", "Chef", 900)]));
	assert.equal(poor.status, "no_results");
});

/** A venue whose lookups and Twitch socket are local. */
class TestVenue extends StreamVenue {
	lookups: string[] = [];
	sent: string[] = [];
	listeners: Record<string, (e: { data?: string }) => void> = {};
	get starting() {
		return this.twitchStarting;
	}
	protected override async resolve(input: string): Promise<Resolution> {
		this.lookups.push(input);
		if (input.includes("nothing")) return { status: "no_results", message: `No results for "${input}".` };
		const id = (input.replace(/[^a-z]/gi, "") + "xxxxxxxxxxx").slice(0, 11);
		return { status: "resolved", media: media(id, `Title of ${input}`) };
	}
	counts: { members: number; online: number } | null = { members: 1200, online: 87 };
	asked = 0;
	protected override async discordCounts() {
		this.asked++;
		return this.counts;
	}
	protected override async twitchSocket(): Promise<WebSocket | null> {
		return {
			send: (s: string) => void this.sent.push(s),
			close: () => {},
			addEventListener: (type: string, fn: (e: { data?: string }) => void) => void (this.listeners[type] = fn),
		} as unknown as WebSocket;
	}
}

async function setup() {
	const pools = namespace(VrcPool);
	const sessions = namespace(StreamSession);
	const venueEnv = { STREAM: sessions, VRC_POOL: pools };
	const venues = namespace(TestVenue, venueEnv);
	Object.assign(env as object, { STREAM: sessions, VRC_POOL: pools, VENUES: venues });
	const s = sessions.getByName("ABCDEFGH");
	await s.create("ABCDEFGH", await sha256("a".repeat(64)), 60, { ...DEFAULT_POLICY, cooldownSeconds: 0, maxPerUser: 5 });
	await s.manage(OWNER, { intake: true });
	const v = venues.getByName("mellozone");
	const claim = (await v.claim("mellozone", "")) as { ok: boolean; created: boolean; key: string };
	return { pools, sessions, venues, s, v, key: claim.key, claim };
}

test("venue: claim once, feed without a stream, chat lines, duplicates and trimming", async () => {
	const { v, key, claim } = await setup();
	assert.equal(claim.created, true);
	assert.match(key, /^[a-f0-9]{64}$/);
	assert.equal(((await v.claim("mellozone", "")) as { code: string }).code, "taken");
	assert.equal(((await v.claim("mellozone", await sha256(key))) as { created: boolean }).created, false);
	assert.equal(await v.authorized(await sha256("f".repeat(64))), false);

	const empty = (await v.feed()) as { linked: boolean; message: string; next: unknown[] };
	assert.equal(empty.linked, false);
	assert.match(empty.message, /No stream is linked/);

	const r = (await v.chat({ platform: "twitch", user: "@Pup", text: "!play something" })) as { reply: string };
	assert.match(r.reply, /no stream is linked/, "a request without a session is answered, not dropped");
	await v.chat({ id: "m1", platform: "youtube", user: "Fox", text: "<b>hello</b>", color: "#ff00ff" });
	assert.equal(((await v.chat({ id: "m1", platform: "youtube", user: "Fox", text: "<b>hello</b>" })) as { duplicate?: boolean }).duplicate, true);
	const chat = ((await v.feed()) as { chat: { u: string; t: string; c: string; p: string; s: number }[] }).chat;
	assert.deepEqual(chat.at(-1), { n: chat.at(-1)?.n, u: "Fox", t: "(b)hello(/b)", c: "#ff00ff", p: "youtube", s: 0 });
	assert.equal(chat.filter((c) => c.s === 1).length, 1, "the answer to the request is shown as a world line");
	assert.equal(((await v.chat({ platform: "myspace" as never, user: "x", text: "hi" })) as { ok: boolean }).ok, true, "unknown platforms count as local");
	for (let i = 0; i < CHAT_KEEP + 10; i++) await v.chat({ platform: "twitch", user: "u", text: `line ${i}` });
	assert.equal(((await v.feed()) as { chat: unknown[] }).chat.length, 25, "the world gets the last 25");
});

test("venue: requests from chat, slots, the world starting one, skip and withdraw", async () => {
	const clock = fakeClock();
	try {
		const { v, s, pools } = await setup();
		// Linking needs the owner (checked by the route); here the session links directly.
		assert.equal(((await s.venueFeed("mellozone")) as { code: string }).code, "not_linked");
		await s.linkVenue(OWNER, "mellozone");
		await v.configure({ session: "ABCDEFGH" });

		const a = (await v.chat({ id: "1", platform: "twitch", user: "Pup", userId: "pup", text: "!play first song" })) as { reply: string };
		assert.match(a.reply, /^@Pup added: Title of first song \(#1 in line\)$/);
		await v.chat({ id: "2", platform: "youtube", user: "Fox", userId: "UCfox", text: "!sr second song" });
		const none = (await v.chat({ id: "3", platform: "twitch", user: "Pup", userId: "pup", text: "!play nothing here" })) as { reply: string };
		assert.match(none.reply, /No results/);
		assert.match(((await v.chat({ platform: "twitch", user: "Pup", text: "!play" })) as { reply: string }).reply, /type !play and a song/);

		clock.advance(3000);
		const feed = (await v.feed()) as { linked: boolean; accepting: boolean; now: unknown; next: { slot: number; id: string; title: string; by: string; from: string }[] };
		assert.equal(feed.linked, true);
		assert.equal(feed.accepting, true);
		assert.equal(feed.now, null);
		assert.deepEqual(feed.next.map((x) => [x.title, x.by, x.from]), [["Title of first song", "Pup", "twitch"], ["Title of second song", "Fox", "youtube"]]);
		const pool = pools.getByName("pool-v1");
		const entry = pool.lookup(feed.next[0].slot);
		assert.equal(entry?.key, `live:mellozone:${feed.next[0].id}`);
		assert.equal(entry?.kind, "video");
		assert.notEqual(feed.next[0].slot, feed.next[1].slot);
		const again = (await v.feed()) as { next: { slot: number }[] };
		assert.equal(again.next[0].slot, feed.next[0].slot, "a request keeps its slot");

		// A world loads the first request's link: it plays; loading it again changes nothing.
		await liveStarted(entry?.key as string);
		assert.equal(((await v.started(feed.next[0].id)) as { changed: boolean }).changed, false);
		clock.advance(3000);
		const playing = (await v.feed()) as { now: { title: string; slot: number }; next: unknown[] };
		assert.equal(playing.now.title, "Title of first song");
		assert.equal(playing.now.slot, feed.next[0].slot);
		assert.equal(playing.next.length, 1);
		assert.match(((await v.chat({ platform: "twitch", user: "Pup", text: "!np" })) as { reply: string }).reply, /Now playing: Title of first song \(asked for by Pup\)/);
		assert.match(((await v.chat({ platform: "twitch", user: "Pup", text: "!queue" })) as { reply: string }).reply, /^1 waiting\. Next: Title of second song/);

		// The second one starts: the first is finished.
		await v.started(feed.next[1].id);
		const q = (s.queue(OWNER) as { history: { media: { title: string } | null; state: string }[] }).history;
		assert.deepEqual(q.filter((h) => h.state === "completed").map((h) => h.media?.title), ["Title of first song"]);

		// Only moderators skip; viewers get no answer.
		assert.equal(((await v.chat({ platform: "twitch", user: "Pup", text: "!skip" })) as { reply: string | null }).reply, null);
		assert.match(((await v.chat({ platform: "twitch", user: "Mod", text: "!skip", mod: true })) as { reply: string }).reply, /^Skipped: Title of second song/);
		clock.advance(3000);
		assert.equal(((await v.feed()) as { now: unknown }).now, null);

		// A viewer takes back their own waiting request.
		await v.chat({ id: "9", platform: "twitch", user: "Pup", userId: "pup", text: "!play third song" });
		assert.match(((await v.chat({ platform: "twitch", user: "Fox", userId: "fox", text: "!wrong" })) as { reply: string }).reply, /no waiting request/);
		assert.match(((await v.chat({ platform: "twitch", user: "Pup", userId: "pup", text: "!wrong" })) as { reply: string }).reply, /removed: Title of third song/);

		// Paused, then a request: refused with the session's own message.
		await s.manage(OWNER, { intake: false });
		assert.match(((await v.chat({ platform: "twitch", user: "Pup", text: "!play more" })) as { reply: string }).reply, /paused/);
		clock.advance(3000);
		assert.match(((await v.feed()) as { message: string }).message, /paused/);

		// A session linked to another world doesn't answer this one.
		await s.linkVenue(OWNER, "elsewhere");
		clock.advance(3000);
		assert.match(((await v.feed()) as { message: string }).message, /ended/);
	} finally {
		clock.restore();
	}
});

test("venue: Twitch chat is read anonymously while the world is in use", async () => {
	const clock = fakeClock();
	try {
		const { v, s } = await setup();
		await s.linkVenue(OWNER, "mellozone");
		await v.configure({ session: "ABCDEFGH", twitch: "MelloZone" });
		const tv = v as TestVenue;
		assert.equal(tv.sent.length, 0, "nothing connects until a world asks for the feed");
		await v.feed();
		await tv.starting;
		assert.equal(tv.sent[0], "CAP REQ :twitch.tv/tags twitch.tv/commands");
		assert.equal(tv.sent[1], "PASS SCHMOOPIIE");
		assert.match(tv.sent[2], /^NICK justinfan\d+$/);
		assert.equal(tv.sent[3], "JOIN #mellozone");
		assert.equal((v.status() as { twitchConnected: boolean }).twitchConnected, true);

		// Data arrives in pieces; a line is handled once it is complete.
		await tv.ircData("PING :tmi.twitch.tv\r\n@badges=;display-name=Pup;id=t1 :pup!pup@pup.tmi.twitch.tv PRIVMSG #mellozone :!play twitch ");
		assert.equal(tv.sent.at(-1), "PONG :tmi.twitch.tv");
		assert.equal(tv.lookups.length, 0);
		await tv.ircData("song\r\n");
		assert.deepEqual(tv.lookups, ["twitch song"]);

		// Chat only: commands are shown but not acted on.
		await v.configure({ twitchCommands: false });
		await tv.ircData("@badges=;display-name=Pup;id=t2 :pup!pup@pup.tmi.twitch.tv PRIVMSG #mellozone :!play another\r\n");
		assert.equal(tv.lookups.length, 1);
		assert.ok(((await v.feed()) as { chat: { t: string }[] }).chat.some((c) => c.t === "!play another"));

		// Twitch drops the socket: the next world read connects again.
		const joins = () => tv.sent.filter((x) => x === "JOIN #mellozone").length;
		tv.listeners.close?.({});
		assert.equal((v.status() as { twitchConnected: boolean }).twitchConnected, false);
		await v.feed();
		await tv.starting;
		assert.equal(joins(), 2);
		await v.feed();
		await tv.starting;
		assert.equal(joins(), 2, "one connection at a time");

		// Nobody has asked for the feed for a while: the alarm disconnects.
		clock.advance(11 * 60_000);
		await v.alarm();
		assert.equal((v.status() as { twitchConnected: boolean }).twitchConnected, false);
	} finally {
		clock.restore();
	}
});

test("routes: world link setup, owner check, chat, and the public feed", async () => {
	const { sessions } = await setup();
	const base = "https://yts.foulfoxhacks.dev";
	const call = (path: string, init: RequestInit = {}) => {
		const req = new Request(base + path, init);
		const url = new URL(req.url);
		return streamRoutes(req, url, url.pathname, { hl: "en", gl: "US", clientVersion: "x" }) as Promise<Response>;
	};
	const json = { "Content-Type": "application/json" };
	assert.equal((await call("/api/stream/v1/venues/Bad_Name", { method: "POST", headers: json, body: "{}" })).status, 400);
	const made = await call("/api/stream/v1/venues/dankden", { method: "POST", headers: json, body: JSON.stringify({ twitch: "mellozone" }) });
	assert.equal(made.status, 201);
	const { key, twitch } = (await made.json()) as { key: string; twitch: string };
	assert.equal(twitch, "mellozone");
	assert.equal((await call("/api/stream/v1/venues/dankden", { method: "POST", headers: json, body: "{}" })).status, 403, "taken without the key");
	const vk = { ...json, "X-Venue-Key": key };
	assert.equal((await call("/api/stream/v1/venues/dankden", { method: "POST", headers: { ...vk, Origin: base }, body: "{}" })).status, 403, "not from browsers");
	assert.equal((await call("/api/stream/v1/venues/dankden", { method: "POST", headers: vk, body: JSON.stringify({ volume: 3 }) })).status, 400);

	// Linking a session needs that session's owner token.
	assert.equal((await call("/api/stream/v1/venues/dankden", { method: "POST", headers: vk, body: JSON.stringify({ session: "ABCDEFGH" }) })).status, 401);
	const linked = await call("/api/stream/v1/venues/dankden", { method: "POST", headers: { ...vk, Authorization: `Bearer ${"a".repeat(64)}` }, body: JSON.stringify({ session: "ABCDEFGH" }) });
	assert.equal(linked.status, 200);
	assert.equal(((await linked.json()) as { session: string }).session, "ABCDEFGH");
	assert.equal(((sessions.getByName("ABCDEFGH").queue(OWNER) as { audit: { action: string }[] }).audit[0].action), "venue.link");

	assert.equal((await call("/api/stream/v1/venues/dankden/chat", { method: "POST", headers: json, body: JSON.stringify({ platform: "youtube", user: "A", text: "hi" }) })).status, 401);
	const said = (await (await call("/api/stream/v1/venues/dankden/chat", { method: "POST", headers: vk, body: JSON.stringify({ platform: "youtube", user: "A", userId: "UCa", text: "!play routed song" }) })).json()) as { reply: string };
	assert.match(said.reply, /added: Title of routed song/);
	assert.equal((await call("/api/stream/v1/venues/dankden")).status, 401);
	assert.equal(((await (await call("/api/stream/v1/venues/dankden", { headers: { "X-Venue-Key": key } })).json()) as { name: string }).name, "dankden");
	assert.equal((await call("/api/stream/v1/venues/dankden/socket")).status, 426);

	const feed = await vrcLive("dankden");
	assert.equal(feed.headers.get("Cache-Control"), "no-store");
	const body = (await feed.json()) as { next: { title: string }[]; chat: { t: string }[] };
	assert.equal(body.next[0].title, "Title of routed song");
	assert.equal((await vrcLive("NOPE")).status, 404);
	assert.equal(JSON.stringify(body).includes(key), false, "the key is never in the feed");
});

test("community wall: real counts only, cached, and left out when they are old", async () => {
	const clock = fakeClock();
	try {
		const { v } = await setup();
		const tv = v as TestVenue;
		type Wall = { members?: number; online?: number; message: string; announcement: string; events: { when: string; name: string }[] };
		const wall = async () => (await v.community()) as unknown as Wall;
		assert.equal((await wall()).members, undefined);
		assert.equal(tv.asked, 0, "no invite, nothing asked");
		await v.configure({ discord: "melloInvite", announcement: "Hi <b>all", events: [{ when: "Fri 20:00", name: "Listening party" }] });
		const a = await wall();
		assert.deepEqual([a.members, a.online, a.announcement, a.events[0].name], [1200, 87, "Hi (b)all", "Listening party"]);
		await wall();
		assert.equal(tv.asked, 1, "cached");
		// The invite expires: the last numbers stay for a while, then go.
		tv.counts = null;
		clock.advance(6 * 60_000);
		assert.equal((await wall()).members, 1200);
		assert.equal(tv.asked, 2);
		clock.advance(7 * 60 * 60_000);
		const old = await wall();
		assert.equal(old.members, undefined);
		assert.match(old.message, /unavailable/);
	} finally {
		clock.restore();
	}
});

test("desktop app: links with the key in the body, and shows chat without acting on it", async () => {
	const { venues } = await setup();
	const base = "https://yts.foulfoxhacks.dev";
	const post = (path: string, bearer: string, body: unknown) => {
		const req = new Request(base + path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
		const url = new URL(req.url);
		return streamRoutes(req, url, url.pathname, { hl: "en", gl: "US", clientVersion: "x" }) as Promise<Response>;
	};
	const owner = "a".repeat(64);
	const path = "/api/stream/v1/venues/fromdesk";
	const made = (await (await post(path, owner, { session: "ABCDEFGH" })).json()) as { key: string };
	assert.match(made.key, /^[a-f0-9]{64}$/);
	assert.equal((await post(path, owner, { session: "ABCDEFGH" })).status, 403, "the session owner's token alone isn't enough");
	assert.equal((await post(path, owner, { session: "ABCDEFGH", key: made.key })).status, 200);
	assert.equal((await post(path, owner, { key: made.key, discord: "bad code!" })).status, 400);
	const said = (await (await post(`${path}/chat`, made.key, { platform: "tiktok", id: "1", user: "Fan", userId: "42", text: "!play a song", commands: false })).json()) as { ok: boolean; reply: string | null };
	assert.deepEqual([said.ok, said.reply], [true, null]);
	const v = venues.getByName("fromdesk") as TestVenue;
	assert.equal(v.lookups.length, 0, "the app already handled it");
	assert.ok(((await v.feed()) as { chat: { t: string; p: string }[] }).chat.some((c) => c.p === "tiktok" && c.t === "!play a song"));
	const req = new Request(`${base}/api/stream/v1/venues/fromdesk`, { headers: { Authorization: `Bearer ${owner}` } });
	assert.equal(((await streamRoutes(req, new URL(req.url), path, { hl: "en", gl: "US", clientVersion: "x" })) as Response).status, 401);
});

test("whitelist: Discord-signed slash commands keep a verified list the world reads as codes only", async () => {
	const { v } = await setup();
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
	const pub = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
	const send = async (it: unknown, sign = true) => {
		const body = JSON.stringify(it);
		const ts = String(Math.floor(Date.now() / 1000));
		const sig = sign ? Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(ts + body))).toString("hex") : "0".repeat(128);
		return v.discordInteraction(body, sig, ts);
	};
	const said = (r: { body: unknown }) => (r.body as { data: { content: string } }).data.content;
	const member = (id: string, perms = "0") => ({ permissions: perms, user: { id, username: `u${id}` } });
	const cmd = (name: string, options: { name: string; value: string }[], who = member("1")) => ({ type: 2, data: { name, options }, member: who });

	assert.equal((await send({ type: 1 })).status, 404, "no app linked yet");
	await v.configure({ discordApp: pub });
	assert.equal((await send({ type: 1 }, false)).status, 401, "unsigned is refused");
	assert.deepEqual((await send({ type: 1 })).body, { type: 1 }, "Discord's ping");
	{
		// through the real route, as Discord calls it
		const body = JSON.stringify({ type: 1 });
		const ts = String(Math.floor(Date.now() / 1000));
		const sig = Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(ts + body))).toString("hex");
		const req = new Request("https://yts.foulfoxhacks.dev/api/stream/v1/venues/mellozone/discord", { method: "POST", headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts }, body });
		const res = (await streamRoutes(req, new URL(req.url), new URL(req.url).pathname, { hl: "en", gl: "US", clientVersion: "x" })) as Response;
		assert.equal(res.status, 200, "the interactions URL reaches the venue");
		assert.deepEqual(await res.json(), { type: 1 });
	}
	assert.match(said(await send(cmd("link", [{ name: "name", value: "Foxy Fox" }]))), /Linked as Foxy Fox/);
	assert.match(said(await send(cmd("verify", [{ name: "user", value: "1" }]))), /Only moderators/, "members can't verify themselves");
	const mod = member("9", String(1 << 28));
	assert.match(said(await send(cmd("verify", [{ name: "user", value: "2" }], mod))), /hasn't used \/link/);
	assert.match(said(await send(cmd("verify", [{ name: "user", value: "1" }], mod))), /Foxy Fox is verified/);

	const list = v.whitelist() as unknown as { salt: string; codes: string[] };
	assert.equal(list.codes.length, 1);
	assert.equal(list.codes[0], nameCode(list.salt, "  foxy FOX "), "the world's code ignores case and spaces");
	assert.ok(!JSON.stringify(list).toLowerCase().includes("foxy"), "no names in what the world reads");

	assert.match(said(await send(cmd("link", [{ name: "name", value: "New Name" }]))), /verifying again/);
	assert.equal((v.whitelist() as unknown as { codes: string[] }).codes.length, 0, "a new name needs verifying again");
	assert.match(said(await send(cmd("whitelist", [], mod))), /^0 verified/);
});
