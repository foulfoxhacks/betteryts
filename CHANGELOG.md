# Changelog

BetterYTS by FoulFoxHacks — created by Sammy The Femboy Puppy. Site/API versions; the VRChat
packages and BetterYTS Music have their own changelogs.

## Unreleased (not deployed)

- **Stream in VRChat worlds:** a world link (`/api/stream/v1/venues/{name}`) connects a stream
  session to a world. The server reads a Twitch channel's chat anonymously, and bots send chat over a
  WebSocket or HTTP with the venue key. `!play`/`!sr`, `!video`, `!np`, `!queue`, `!wrong` and
  moderators' `!skip` go through the session's normal rules. Worlds read `/vrc/live/{name}`: the
  last chat lines, the playing request and the next ones, each with its own pool slot. Loading a
  slot marks the request playing. Guide: `docs/stream/vrchat-world.md`.
- **Community wall for worlds:** `/vrc/community/{name}` gives a Discord server's member and online
  counts from its public invite (asked at most every 5 minutes, left out after 6 hours without an
  answer), plus an announcement and up to 4 events. New world link settings: `discord`,
  `announcement`, `events`, and `key` for clients that can't send `X-Venue-Key`.
- **Show-only chat:** a chat line with `"commands": false` appears in the world without being acted
  on. Chat and status also accept the venue key as a bearer token.
- **BetterYTS Stream Desktop → world:** the app sends its TikTok, Twitch and YouTube chat to a world
  (show-only, since the app handles the commands) and links the world to each new session. The venue
  key stays in the system keychain.
- **Verified members for worlds:** a world's own Discord app keeps a list of verified members
  through slash commands (`/link`, `/verify`, `/unverify`, `/whitelist`) sent to
  `/api/stream/v1/venues/{name}/discord`. Every request must be signed by the app; no bot token is
  stored. Worlds read `/vrc/whitelist/{name}`: scrambled name codes, never names. New world link
  setting: `discordApp`. `scripts/discord-commands.mjs` registers the commands.
- **Spotify track links in requests** are matched to the same song on YouTube (title, artist,
  length; poor matches are refused). Spotify audio itself can't play outside Spotify's apps.

- **Open videos for VRChat worlds:** `/vrc/search?src=open&q=` finds videos on PeerTube sites and
  redirects world players to the video's own stream, so playback doesn't need VRChat's YouTube
  support. No video is stored or relayed. Videos that would play without sound are left out.
- **Status page:** `/status` and `/api/status`, with live checks and whether videos are really
  starting in VRChat, from anonymous world reports (`/vrc/report/{youtube|open}/{ok|fail}`).

## 1.1.1 (proposed, not deployed)

### Security
- **In-world linking:** an activation code now belongs to the world client that asked for it.
  Pool slots are public and numbered, so before this anyone could walk `/vrc/p/0…19999` and read
  pending codes (and send their own playlists into someone else's world) or a delivered library
  and its save key. Other callers now get `"status": "expired"`.
- Rate limits and wrong-key lockouts count an IPv6 caller by its /64, so rotating addresses no
  longer resets them.
- Error logs no longer contain activation codes, OAuth codes, states or tokens, or saved-library
  key halves.
- Server-rendered TikTok linking pages send a strict Content-Security-Policy (no scripts).

### Fixes
- Saved libraries are deleted at exactly 30 days (they lasted until just after).
- In-world video slot redirects aren't cacheable: slots are reused, so a cached redirect could
  play the wrong video.
- The TikTok linking page says when TikTok is in testing (sandbox) and only tester accounts can
  sign in.

### Accuracy
- "Ad-free" now says what it means: ad-free *search results*; YouTube's own player can still show
  ads. "No cookies / no accounts" claims corrected (sign-ins are optional; TikTok linking uses one
  short-lived state cookie).
- README feature status; docs say the linking UI isn't in a released VRChat package yet.
- Search protocol v1 vs linking protocol v2 explained; the "slots last 24 hours" promise removed
  (there's no minimum lifetime).

### Added
- `docs/vrchat-install.md`: beginner world-setup guide.
- Tests that run the real Durable Objects and router on Node's built-in SQLite (63 tests).
- GitHub Actions CI: typecheck, tests, build, front-end syntax, `npm audit`, secret scan.
- Skip-to-content link on every page.

## 1.1.0
- TikTok in-world linking (sandbox), `/terms`, linking v2, OAuth imports, watch-party sync v2,
  plugins, backup, transcripts, OpenAPI. See git history for details.
