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

`GET /api/stream/v1/venues/{name}` with `X-Venue-Key` shows the settings, whether Twitch is connected, how many bots are connected and when a world last read the feed.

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

The same line can be sent over HTTP: `POST /api/stream/v1/venues/{name}/chat` with `X-Venue-Key` and the JSON above, without `type`.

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
