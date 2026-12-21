// OpenAPI 3.1 description of the BetterYTS API, served at /api/openapi.json so integrations can
// generate clients. Kept next to the routes it describes: add an entry here with every new endpoint
// (test/openapi.test.ts checks that /api lists nothing this file is missing).

type Param = { name: string; in: "query" | "path"; required?: boolean; description: string; schema: Record<string, unknown> };

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const q = (name: string, description: string, schema: Record<string, unknown> = { type: "string" }, required = false): Param => ({ name, in: "query", required, description, schema });
const p = (name: string, description: string, pattern?: string): Param => ({ name, in: "path", required: true, description, schema: pattern ? { type: "string", pattern } : { type: "string" } });

const VIDEO_ID = "^[A-Za-z0-9_-]{11}$";
const ROOM = "^[A-HJ-NP-Z2-9]{6}$";
const options = [
	q("type", "Result type", { type: "string", enum: ["all", "video", "channel", "playlist", "movie"] }),
	q("sort", "Sort order", { type: "string", enum: ["relevance", "rating", "date", "views"] }),
	q("duration", "Under 4 min, 4–20 min, over 20 min", { type: "string", enum: ["short", "medium", "long"] }),
	q("upload", "Upload date", { type: "string", enum: ["hour", "today", "week", "month", "year"] }),
	q("features", "Comma-separated: 4k, hd, hdr, cc, subtitles, live, 360, vr180, 3d, location, purchased"),
	q("hl", "Interface language, e.g. en"),
	q("gl", "Region, e.g. US"),
];
const json = (description: string, schema: Record<string, unknown> = { type: "object" }) => ({ description, content: { "application/json": { schema } } });
const redirect = (description: string) => ({ description, headers: { Location: { schema: { type: "string" } } } });
const err = { $ref: "#/components/responses/Error" };

/** A JSON POST operation. */
function post(summary: string, body: Record<string, unknown>, responses: Record<string, unknown>, tag: string, description?: string, parameters?: Param[]) {
	return {
		post: {
			summary,
			...(description ? { description } : {}),
			tags: [tag],
			...(parameters ? { parameters } : {}),
			requestBody: { required: true, content: { "application/json": { schema: body } } },
			responses: { ...responses, "4XX": err, "5XX": err },
		},
	};
}

function op(summary: string, parameters: Param[], responses: Record<string, unknown>, tag: string, description?: string) {
	return { get: { summary, ...(description ? { description } : {}), tags: [tag], parameters, responses: { ...responses, "4XX": err, "5XX": err } } };
}

export function openapi(origin: string, version: string) {
	return {
		openapi: "3.1.0",
		info: {
			title: "BetterYTS API",
			version,
			description:
				"Ad-free YouTube search and video data as JSON, VRChat-ready redirects, ProTV playlists and watch-party rooms. Free to use within the fair-use notes in the docs. Search queries accept operators like channel:@name, -word, -shorts, duration:long, after:2026-01-01.",
			contact: { name: "FoulFoxHacks", url: "https://github.com/foulfoxhacks/betteryts/issues" },
			license: { name: "See repository", url: "https://github.com/foulfoxhacks/betteryts" },
		},
		externalDocs: { description: "Docs", url: `${origin}/docs` },
		servers: [{ url: origin }],
		tags: [
			{ name: "Search" },
			{ name: "Videos" },
			{ name: "Browse" },
			{ name: "Add-ons", description: "SponsorBlock, Return YouTube Dislike, DeArrow, lyrics" },
			{ name: "Import", description: "Spotify playlists to YouTube" },
			{ name: "VRChat", description: "Redirects and files for in-world video players" },
			{ name: "Rooms", description: "Watch parties" },
			{ name: "Meta" },
		],
		paths: {
			"/api/search": op("Search YouTube (no ads, optional Shorts/shelf filtering)", [q("q", "Search query (operators allowed)", { type: "string", maxLength: 200 }, true), ...options, q("shorts", "Include Shorts", { type: "boolean", default: true }), q("shelves", "Include shelf rows", { type: "boolean", default: false }), q("dearrow", "Add DeArrow branding to the first 25 videos", { type: "boolean", default: false }), q("page", "Continuation token from `next`")], { 200: json("Results", { $ref: "#/components/schemas/SearchResponse" }) }, "Search"),
			"/api/suggest": op("Search autocomplete", [q("q", "Partial query", { type: "string" }, true)], { 200: json("Suggestions") }, "Search"),
			"/api/video/{id}": op("Video details with SponsorBlock, Return YouTube Dislike and DeArrow", [p("id", "Video ID", VIDEO_ID)], { 200: json("Video") }, "Videos"),
			"/api/transcript/{id}": op("Captions as timed lines", [p("id", "Video ID", VIDEO_ID), q("lang", 'Language code; "xx:asr" for the auto-generated track')], { 200: json("Transcript", { $ref: "#/components/schemas/Transcript" }) }, "Videos"),
			"/api/playlist/{id}": op("A playlist's videos", [p("id", "Playlist ID"), q("page", "Continuation token")], { 200: json("Playlist page") }, "Browse"),
			"/api/channel/{ref}": op("A channel's details and videos", [p("ref", "Channel ID (UC…) or @handle"), q("tab", "Tab", { type: "string", enum: ["videos", "live", "shorts", "playlists"] }), q("page", "Continuation token")], { 200: json("Channel page") }, "Browse"),
			"/api/segments/{id}": op("SponsorBlock segments", [p("id", "Video ID", VIDEO_ID), q("categories", "Comma-separated SponsorBlock categories")], { 200: json("Segments", { type: "array" }) }, "Add-ons"),
			"/api/dislikes/{id}": op("Return YouTube Dislike votes", [p("id", "Video ID", VIDEO_ID)], { 200: json("Votes") }, "Add-ons"),
			"/api/branding/{id}": op("DeArrow title and thumbnail", [p("id", "Video ID", VIDEO_ID)], { 200: json("Branding") }, "Add-ons", "Batch form: /api/branding?ids=a,b,c"),
			"/api/lyrics": op("Synced lyrics from LRCLIB", [q("title", "Video title"), q("channel", "Uploader"), q("track", "Song title"), q("artist", "Artist"), q("duration", "Seconds", { type: "integer" })], { 200: json("Lyrics") }, "Add-ons"),
			"/api/spotify": op("A public Spotify playlist or album's tracks (up to 100)", [q("url", "open.spotify.com link, spotify: URI or ID", { type: "string" }, true)], { 200: json("Collection") }, "Import", "Also /api/spotify/{playlist|album}/{id}."),
			"/api/match": op("The YouTube video that best matches a song", [q("track", "Song title", { type: "string" }, true), q("artist", "Artist"), q("duration", "Seconds", { type: "integer" })], { 200: json("Match with confidence high|low|none") }, "Import"),
			"/api/rooms/new": op("Create a watch-party room", [], { 200: json("{ code, hostKey }: keep the hostKey to be the host") }, "Rooms"),
			"/api/rooms/{code}": op("Room state", [p("code", "Room code", ROOM)], { 200: json("State, position, queue, member count") }, "Rooms", "Join with a WebSocket at /api/rooms/{code}/ws (messages documented in /docs#rooms)."),
			"/api/ecosystem": op("Every BetterYTS project and its version", [], { 200: json("Projects") }, "Meta"),
			"/api/status": op("Live status of search, in-world links, reported playback and VRChat", [], { 200: json("{ ok, build, checkedAt, services: [{ id, name, state: up|degraded|down|unknown, detail, ms }] }") }, "Meta"),
			"/api/health": op("Service health and build", [], { 200: json("{ ok, version, build }") }, "Meta"),
			"/api/health/vrchat": op("VRChat Worker and URL pool readiness; external playback not checked", [], { 200: json("Backend ready"), 503: json("Pool unavailable") }, "Meta"),
			"/api/health/vrchat/pool": op("Aggregate URL pool occupancy and recent assignments; no playback guarantee", [], { 200: json("Pool capacity snapshot"), 503: json("Pool unavailable") }, "Meta"),
			"/api/openapi.json": op("This document", [], { 200: json("OpenAPI 3.1") }, "Meta"),
			"/search": op("VRChat / media players: redirect to the top video (browsers get the results page)", [q("q", "Search query (operators allowed)", { type: "string" }, true), ...options], { 302: redirect("To the video") }, "VRChat"),
			"/lucky": op("Always redirect to a matching video", [q("q", "Search query (operators allowed)", { type: "string" }, true), q("n", "Pick the nth result", { type: "integer", minimum: 1, maximum: 20 }), q("shorts", "Allow Shorts", { type: "boolean" }), q("live", "Allow live", { type: "boolean" }), q("minlen", "Minimum seconds", { type: "integer" }), q("maxlen", "Maximum seconds", { type: "integer" }), q("to", "Target", { type: "string", enum: ["watch", "youtu.be", "embed", "music", "page"] }), ...options], { 302: redirect("To the video"), 404: { description: "No results" } }, "VRChat"),
			"/v/{id}": op("Redirect to a video by ID", [p("id", "Video ID", VIDEO_ID), q("to", "Target", { type: "string", enum: ["watch", "youtu.be", "embed", "music"] })], { 302: redirect("To the video") }, "VRChat"),
			"/room/{code}": op("Redirect to what a room is playing now, at the current time", [p("code", "Room code", ROOM)], { 302: redirect("To the video") }, "VRChat"),
			"/vrc/report/{source}/{result}": op("Worlds: say whether a video started (anonymous counts for /status)", [p("source", "youtube or open", "^(youtube|open)$"), p("result", "ok or fail", "^(ok|fail)$")], { 200: json("{ v, ok, counted }"), 404: { description: "Unknown source or result" } }, "VRChat", "Counted at most once per caller every 5 seconds."),
			"/vrc/protv.playlist": op("ProTV playlist file", [q("q", "Search query"), q("list", "Playlist ID"), q("n", "Entries (1–500)", { type: "integer" })], { 200: { description: "ProTV playlist", content: { "text/plain": { schema: { type: "string" } } } } }, "VRChat"),
			"/api/auth/config": op("Which sign-ins this server offers", [], { 200: json("{ google, spotify, spotifyClientId }") }, "Meta"),
			"/auth/spotify/start": op("Sign in with Spotify (PKCE; no secret)", [q("state", "Your random state; start it with web_ for the site", { type: "string" }, true), q("code_challenge", "base64url(SHA-256(verifier))", { type: "string" }, true)], { 302: redirect("To Spotify's consent page") }, "Import", "Spotify answers at /auth/spotify/callback, which sends web_ states back to the site and others to the app. Exchange the code with Spotify directly using your verifier."),
			"/vrc/link/start/{service}": op("Linking: get an activation code", [p("service", "youtube, spotify or tiktok (TikTok: the player signs in at /inworld/tiktok)")], { 200: json("{ v:2, ok, service, code, url, expiresIn, poll }") }, "VRChat", "Errors are HTTP 200 { v:2, ok:false, error }. See docs/vrchat-protocol.md › Linking."),
			"/vrc/l/{a}": op("Linking: first half of a saved library's key", [p("a", "0-9999", "^\\d{1,4}$")], { 200: json('{ status: "next" } (never reveals whether it exists)') }, "VRChat"),
			"/vrc/k/{b}": op("Linking: second half of the key, from the same caller within 60 s", [p("b", "0-9999", "^\\d{1,4}$")], { 200: json('{ status: "linked", playlists, library: { a, b } } with a new key, or { status: "missing" }') }, "VRChat", "Five wrong pairs an hour lock the caller out."),
			"/vrc/forget": op("Linking: delete the library this caller linked or loaded in the last minute", [], { 200: json('{ status: "forgotten" | "nothing" }') }, "VRChat"),
			"/api/inworld/check": op("Is this activation code waiting?", [q("code", "AAAA-BBBB", { type: "string" }, true)], { 200: json("{ ok, code, service }") }, "VRChat"),
			"/api/inworld/complete": post(
				"Send playlists to the world waiting on a code",
				{ type: "object", required: ["code", "service", "library"], properties: { code: { type: "string" }, service: { enum: ["youtube", "spotify"] }, save: { type: "boolean", description: "Keep for the player's next visit (30 days); default: this visit only" }, library: { type: "object", properties: { playlists: { type: "array", items: { type: "object", properties: { name: { type: "string" }, tracks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, channel: { type: "string" } } } } } } } } } } },
				{ 200: json("{ ok, saved, playlists, tracks }") },
				"VRChat",
				"Content-Type must be application/json; browsers must send this site's Origin.",
			),
			"/api/inworld/library": post(
				"View (export) or delete a saved world library by its key",
				{ type: "object", required: ["key", "action"], properties: { key: { type: "string", example: "0042-9001" }, action: { enum: ["view", "delete"] } } },
				{ 200: json("{ ok, key, savedAt, expiresAt, library } or { ok, deleted }") },
				"VRChat",
			),
			"/vrc/live/{name}": op(
				"A world's BetterYTS Stream link: recent chat, the request playing and the next ones, each with a pool slot to play",
				[{ name: "name", in: "path", required: true, description: "World link name (3-32 lowercase letters, digits or dashes)", schema: { type: "string" } }],
				{ 200: json("{ v, ok, linked, live, accepting, message, now, next[], shout, chat[] }"), 404: { description: "Unknown world link" } },
				"VRChat",
				"Public and read-only. Loading a request's slot (/vrc/p/{slot}) tells the stream that request started.",
			),
			"/vrc/community/{name}": op(
				"A world's community wall: Discord member counts, the announcement and upcoming events",
				[{ name: "name", in: "path", required: true, description: "World link name (3-32 lowercase letters, digits or dashes)", schema: { type: "string" } }],
				{ 200: json("{ v, ok, members, online, updated, message, announcement, events[] }"), 404: { description: "Unknown world link" } },
				"VRChat",
				"Public and read-only. members and online are left out when Discord gave no recent answer.",
			),
			"/vrc/whitelist/{name}": op(
				"A world's verified members, as scrambled name codes the world compares against",
				[{ name: "name", in: "path", required: true, description: "World link name (3-32 lowercase letters, digits or dashes)", schema: { type: "string" } }],
				{ 200: json("{ v, ok, salt, codes[] }"), 404: { description: "Unknown world link" } },
				"VRChat",
				"Public and read-only. Each code is FNV-1a 32-bit of salt + '|' + the lowercased, trimmed VRChat name. Names are never sent.",
			),
			"/api/stream/v1/venues/{name}/discord": post(
				"Discord interactions URL for a world's own Discord app: /link, /verify, /unverify, /whitelist",
				{ type: "object", required: ["type"], properties: { type: { type: "integer", description: "1 ping, 2 slash command" }, data: { type: "object" }, member: { type: "object" } } },
				{ 200: json("A Discord interaction response, shown only to the person who ran the command"), 401: { description: "Not signed with the world's Discord app key" }, 404: { description: "The world has no Discord app linked" } },
				"VRChat",
				"Called by Discord, not by clients. Every request must carry X-Signature-Ed25519 and X-Signature-Timestamp from the app set as discordApp in the world's settings.",
				[{ name: "name", in: "path", required: true, description: "World link name", schema: { type: "string" } }],
			),
			"/vrc/search": op("In-world search for VRChat worlds", [q("q", "Search query", { type: "string" }, true)], { 200: { description: "See docs/vrchat-protocol.md" } }, "VRChat"),
		},
		components: {
			responses: { Error: json("Error", { type: "object", properties: { error: { type: "object", properties: { message: str("What went wrong"), status: { type: "integer" } } } } }) },
			schemas: {
				Video: {
					type: "object",
					properties: {
						type: { enum: ["video", "short"] },
						id: str("Video ID"),
						title: str("Title"),
						url: str("Watch URL"),
						thumbnail: str("Thumbnail URL"),
						duration: { type: ["string", "null"] },
						durationSeconds: { type: ["integer", "null"] },
						views: { type: ["string", "null"] },
						published: { type: ["string", "null"], description: 'Relative, e.g. "3 weeks ago"' },
						channel: { type: ["object", "null"], properties: { name: { type: "string" }, id: { type: ["string", "null"] }, handle: { type: ["string", "null"] } } },
						live: { type: "boolean" },
						isShort: { type: "boolean" },
					},
				},
				SearchResponse: {
					type: "object",
					properties: {
						query: str("The query as sent"),
						count: { type: "integer" },
						results: { type: "array", items: { oneOf: [{ $ref: "#/components/schemas/Video" }, { type: "object", description: "Channel or playlist" }] } },
						next: { type: ["string", "null"], description: "Pass as ?page= for more" },
						blocked: { type: "object", description: "How many ads, Shorts, shelf items and operator mismatches were removed" },
						operators: { type: ["object", "null"], description: "Parsed search operators, if any" },
					},
				},
				Transcript: {
					type: "object",
					properties: {
						id: str("Video ID"),
						language: { type: ["object", "null"], properties: { code: { type: "string" }, name: { type: "string" }, auto: { type: "boolean" } } },
						languages: { type: "array", items: { type: "object" } },
						lines: { type: "array", items: { type: "object", properties: { start: { type: "number" }, dur: { type: "number" }, text: { type: "string" } } } },
					},
				},
			},
		},
	};
}
