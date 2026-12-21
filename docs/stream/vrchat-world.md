# BetterYTS Stream in a VRChat world

A VRChat world can show a stream's chat and play its song requests. Viewers type `!play` in Twitch, YouTube or TikTok chat. The song joins the stream's normal request queue, with the same rules (cooldowns, limits, blocklist, approval) as every other source. The world's player plays it.

A world can't open a chat connection or send anything private. So the BetterYTS server reads chat and turns commands into requests. The world reads a public summary every 10 seconds.

```
Twitch chat ──(read by the server, anonymous)──┐
Bots: Streamer.bot, Discord, YouTube bots ──(WebSocket or HTTP + venue key)──┤
                                               ▼
                         world link "mellozone" (StreamVenue)
                                               │  request commands
                                               ▼
                         stream session ABCD2345 (StreamSession): queue, rules, moderation
                                               │
GET /vrc/live/mellozone  ◄─────────────────────┘   chat lines, playing now, up next (each with a pool slot)
        │
VRChat world: chat wall, DJ deck, player loads /vrc/p/<slot>  ──►  the server marks that request "playing"
```

## Names and keys

- **World link name**, for example `mellozone`: 3 to 32 lowercase letters, digits or dashes. It goes in the world (`Mello Zone > Settings > Stream Link`). It's public.
- **Venue key**: 64 hex characters. You get it once, when you claim the name. Bots use it. **Never put it in a world, a URL or a public file.** Anyone can read a published world's contents.
- **Session owner token**: from creating a stream session, as before. You need it to link a session to the world.

## Setup

1. Create a stream session as usual (BetterYTS Stream Desktop, or `POST /api/stream/v1/sessions`). Keep the `code` and `ownerToken`.
2. Claim a world name. This returns the venue key once, so save it:
   ```
   curl -X POST https://yts.foulfoxhacks.dev/api/stream/v1/venues/mellozone \
     -H "Content-Type: application/json" -d "{\"twitch\":\"yourchannel\"}"
   ```
3. Link the session (do this again for every new session):
   ```
   curl -X POST https://yts.foulfoxhacks.dev/api/stream/v1/venues/mellozone \
     -H "Content-Type: application/json" -H "X-Venue-Key: <venue key>" \
     -H "Authorization: Bearer <session owner token>" -d "{\"session\":\"<code>\"}"
   ```
4. Turn requests on for the session (`manage` with `{"intake": true}`, or Go live in the app).
5. In Unity: `Mello Zone > Settings > Stream Link` = `mellozone`, then `Mello Zone > Apply Settings to the Scene`, save and publish.

Settings, all optional, in the same POST:
- `twitch`: a channel name, or `null`. The server reads that channel's chat anonymously (read-only, no Twitch account or token). It stays connected while a world has read the feed in the last 10 minutes.
- `twitchCommands`: `false` shows Twitch chat in the world but ignores its commands. Use this when BetterYTS Stream Desktop already takes requests from the same chat, so they aren't counted twice.
- `session`: a session code, or `null` to unlink.

- `discord`: the code at the end of a Discord invite link (`discord.gg/<code>`), or `null`. The community wall shows that server's member and online counts. Use an invite that doesn't expire.
- `announcement`: a short text for the community wall (up to 160 characters).
- `events`: up to 4 `{ "when": "Fri 9pm UTC", "name": "Riddim night" }` entries for the community wall.
- `discordApp`: your Discord app's public key (64 hex characters), or `null`. Turns on the verified-members list below.
- `key`: the venue key, for clients that send the session owner token as `Authorization` and can't add `X-Venue-Key`.

`GET /api/stream/v1/venues/{name}` with `X-Venue-Key` (or the key as a bearer token) shows the settings, whether Twitch is connected, how many bots are connected and when a world last read the feed.

## Chat commands

| Command | Who | What happens |
|---|---|---|
| `!play <song>` (also `!sr`, `!song`, `!request`, and the session's own request command) | everyone | A song request: words, a YouTube link or a Spotify track link |
| `!video <link or words>` | everyone | A video request, if the session allows videos |
| `!np` | everyone | Says what's playing |
| `!queue` | everyone | Says how many are waiting and what's next |
| `!wrong` (also `!undo`, `!remove`) | everyone | Takes back your own newest waiting request |
| `!skip` | moderators and the streamer | Skips the request playing in the world |

Answers appear on the world's chat wall. Bots receive them too, so they can post them in chat. The server can't post to Twitch itself: it reads chat anonymously.

**Spotify:** Spotify songs only play inside Spotify's apps, so a world can't play Spotify audio. A Spotify track link is looked up on Spotify's public page and matched to the same song on YouTube: same title, artist and length, preferring official uploads. Poor matches are refused rather than played. Playlist and album links are refused.

## Bots: WebSocket

`wss://yts.foulfoxhacks.dev/api/stream/v1/venues/{name}/socket`

1. Send the key first: `{"type":"auth","key":"<venue key>"}`. The answer is `{"type":"ready", …settings}`. A wrong key closes the socket (code 1008).
2. Send each chat line:
   ```json
   {"type":"chat","id":"<platform message id>","platform":"youtube","user":"Display Name","userId":"<stable id>","text":"!play lofi rain","mod":false,"color":"#FF8800"}
   ```
   - `platform`: `twitch`, `youtube`, `tiktok`, `web`, `android`, `vrchat` or `local` (anything else counts as `local`).
   - `id` makes repeats safe: the same platform and ID within 10 minutes is ignored.
   - `mod: true` only for moderators and the streamer. The server trusts the bot on this, so only send it when your platform says so.
   - Each line answers `{"type":"ack","to":<id>,"reply":<text or null>}`.
3. You also receive:
   - `{"type":"reply","text":"…"}`: every answer from the world link (request results, skips). Post it in your chat if you like.
   - `{"type":"now","title":"…","by":"…"}`: a request started in a world.
4. `{"type":"ping"}` → `{"type":"pong"}`. At most 5 messages a second, 4 KB each.

The same line can be sent over HTTP: `POST /api/stream/v1/venues/{name}/chat` with `X-Venue-Key` (or `Authorization: Bearer <venue key>`) and the JSON above, without `type`.

Add `"commands": false` to a line (WebSocket or HTTP) to show it on the chat wall without acting on its commands. Use it when the sender already takes requests from that chat itself, so a `!play` isn't counted twice.

## BetterYTS Stream Desktop

The desktop app can do the bot's job. It sends every TikTok (TikFinity), Twitch and YouTube chat line it reads to the world with `commands: false`: the app already turns those commands into requests. It also links the world to each new session by itself.

1. Create or connect a session in the app.
2. Type the world link name next to **World** and switch it on.
3. The first time, the app claims the name and keeps the venue key in the system keychain. The status line says `linked` and counts the lines sent.

The app has no field for a key, so it can only use a name it claimed itself. A name claimed with curl stays with whoever holds that key. Changing the name in the app forgets the old key.

Commands from Streamer.bot don't pass through the app's chat handling, so they aren't forwarded. Use the Streamer.bot script below for those. A fast chat drops lines rather than letting them pile up (40 waiting at most).

### Streamer.bot (C#)

This forwards every chat message, from any platform Streamer.bot reads, to the world link. Put the venue key in a Streamer.bot global variable (`bysVenueKey`), not in the code.

```csharp
using System;
using System.Net.Http;
using System.Text;

public class CPHInline
{
    static readonly HttpClient http = new HttpClient();
    public bool Execute()
    {
        CPH.TryGetArg("message", out string text);
        if (string.IsNullOrWhiteSpace(text)) return true;
        CPH.TryGetArg("user", out string user);
        CPH.TryGetArg("userId", out string userId);
        if (!CPH.TryGetArg("msgId", out string id)) id = Guid.NewGuid().ToString("N");
        string platform = CPH.TryGetArg("eventSource", out string src) ? src.ToLowerInvariant() : "youtube";
        bool mod = CPH.TryGetArg("isModerator", out bool m) && m || CPH.TryGetArg("isBroadcaster", out bool b) && b;
        string key = CPH.GetGlobalVar<string>("bysVenueKey", true);
        var body = Newtonsoft.Json.JsonConvert.SerializeObject(new { id, platform, user, userId, text, mod });
        var req = new HttpRequestMessage(HttpMethod.Post, "https://yts.foulfoxhacks.dev/api/stream/v1/venues/mellozone/chat");
        req.Headers.Add("X-Venue-Key", key);
        req.Content = new StringContent(body, Encoding.UTF8, "application/json");
        var res = http.SendAsync(req).Result;
        return res.IsSuccessStatusCode;
    }
}
```

Not yet tested against a live Streamer.bot. Argument names differ by platform, as in [streamerbot.md](streamerbot.md).

## What the world reads

`GET /vrc/live/{name}`, public, no cache:

```json
{ "v": 1, "ok": true, "linked": true, "live": true, "accepting": true, "command": "!sr",
  "message": "Requests are open: type !sr and a song in chat.",
  "now":  { "slot": 1234, "id": "<request id>", "title": "…", "by": "Pup", "from": "twitch", "len": 213 },
  "next": [ { "slot": 1235, "id": "…", "title": "…", "by": "Fox", "from": "youtube", "len": 180 } ],
  "shout": { "text": "…", "by": "…" },
  "chat": [ { "n": 41, "u": "Pup", "t": "!play lofi rain", "c": "#1E90FF", "p": "twitch", "s": 0 } ] }
```

- Every request has its own slot in the in-world URL pool (key `live:<name>:<request id>`). When a world's player loads `/vrc/p/<slot>`, the request becomes `playing` and the one before it `completed`. Everyone in an instance loads the same link, so repeats change nothing.
- `chat` holds the last 25 lines. `s: 1` marks answers from the world link. Text has no `<` or `>` (turned into brackets) and no control characters.
- Requester names and titles are public in the world anyway. Nothing else about viewers is sent.

## Community wall

`GET /vrc/community/{name}`, public, no cache:

```json
{ "v": 1, "ok": true, "members": 1234, "online": 210, "updated": "2026-12-18 14:05 UTC",
  "message": "", "announcement": "…", "events": [ { "when": "…", "name": "…" } ] }
```

- Counts come from Discord's public invite data (no bot, no token). The server asks Discord at most every 5 minutes, however many worlds are open.
- `members`, `online` and `updated` are left out when no invite is set, the invite is invalid or expired, or Discord hasn't answered for 6 hours. `message` then says why, and the world shows that instead of numbers. Nothing is estimated.
- Mello Zone uses this address by itself when Settings has a Stream Link and no Community URL.

## Verified members (Discord whitelist)

A world can keep a room for verified members only (Mello Zone: the lower level under the VIP Lounge). The list lives on the server and is kept with slash commands in your community's own Discord server. No bot needs to stay online, and no bot token is stored anywhere.

Setup, once:
1. Create an app in the Discord Developer Portal, add a bot to it and invite it to your server with the `applications.commands` scope.
2. Register the commands, with the token only in your shell for that one run:
   ```
   DISCORD_APP_ID=<application id> DISCORD_BOT_TOKEN=<bot token> node scripts/discord-commands.mjs
   ```
3. In the app's General Information page, set **Interactions Endpoint URL** to `https://yts.foulfoxhacks.dev/api/stream/v1/venues/<world name>/discord`. Discord checks the URL before saving it.
4. Send the app's **Public Key** as `discordApp` in the world link settings (POST above).

Commands (replies are only shown to the person who ran them):
- `/link <VRChat name>`: a member links their VRChat display name. Changing it later removes their verification.
- `/verify @member`, `/unverify @member`: moderators only (Manage Roles or Administrator). Check age your own way first; the server records only who verified and when, never documents.
- `/whitelist`: moderators see how many members are verified.

`GET /vrc/whitelist/{name}`, public, no cache:

```json
{ "v": 1, "ok": true, "salt": "…", "codes": ["9f3a01c2", "…"] }
```

- Each code is FNV-1a 32-bit of `salt + "|" + name`, with the name trimmed and lowercased. The world computes the same code for each visitor's display name and compares. Names never leave the server.
- The codes stop casual reading of the list, not someone who already has a name to test.
- A world can only see display names. Someone who changes theirs in VRChat needs to `/link` again and be verified again.
- Every request to the interactions URL must be signed by your app (Ed25519, within 5 minutes); anything else gets 401.
- A world can't check anyone's age itself. Pair the room with VRChat's 18+ group instances for VRChat's own age check.

## In the world (Mello Zone)

- **Chat wall** (Frequency Room, north wall): the last 14 chat lines, what's playing and up next, and the shoutout.
- **DJ deck** (on the booth): play/pause, stop, next, restart, reload, auto next, seek and volume. It also has the request list with Play and Hide for each, and Requests auto-play. Lights for everyone, music effects for everyone (soft, normal, full; no strobe) and the DJ lock are at the deck too.
- With **Requests auto-play** on, the player's owner plays the next request when a video ends or fails, or when the player is idle. When a moderator types `!skip`, the request disappears from the feed. After two reads without it, the world moves on.
- **Hide** only hides a request in that instance. Remove it for good on the Stream page.

## Limits

- One world link follows one session at a time. Every instance of the world shows the same queue.
- A world reads the feed every 10 seconds. VRChat allows one download per 5 seconds, so a search in the same instance may wait a few seconds.
- The server keeps Twitch connected only while a world is in use.
- Checked on a local server: reading a real Twitch channel, the bot WebSocket, and YouTube and Spotify lookups. Not yet verified: commands typed in a real Twitch chat, a real Streamer.bot, and playback inside VRChat.
