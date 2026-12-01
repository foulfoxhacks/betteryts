# Retiring PearConnect Desktop

PearConnect (Node / Electron, `apps/pearconnect`) is being replaced by **BetterYTS Stream Desktop** (Rust / Tauri, `apps/stream-desktop`). This plan covers moving users over without breaking anyone's stream. Owner rules still apply: **never redeploy pearconnect.mellozone.site**, and PearConnect stays installable from its existing releases.

## Feature map

| PearConnect | BetterYTS Stream Desktop | Status |
|---|---|---|
| Song requests (`!sr`), video, shoutouts | Chat commands → BetterYTS Stream queue (server-side policy) | ✅ |
| Pear Desktop playback, verified adds | Pear Desktop destination (`bys-player`) | ✅ |
| Now playing / next track | Console, Discord presence, local overlay | ✅ |
| Cooldowns, per-user limits, max length, blocklists | BetterYTS Stream session policy (server) | ✅ |
| Allowlisted skipping | Moderation in the console | ✅ (skip by chat command not yet) |
| TikTok via TikFinity (Simple) | TikFinity source | ✅ |
| TikTok via Streamer.bot (Advanced) | Streamer.bot source (`docs/stream/streamerbot.md`) | ✅ |
| Twitch chat | Twitch device-flow sign-in, EventSub + chat, replies | ✅ |
| YouTube chat (scraper Worker) | Official YouTube Data API (`docs/stream/youtube.md`) | ✅ |
| Local webhook / JSON API | Local API (`/v1/*`, bearer token) | ✅ |
| Discord Rich Presence | Discord Rich Presence | ✅ |
| Queue / player overlays, social ticker, portrait layouts | Local overlay (now playing, alerts) | Partial: no ticker or portrait layouts yet |
| Temporary website request codes | BetterYTS Stream `/stream` request form | ✅ |
| Guided setup / test flow | Console rows with status per source | Partial |
| — | Automations, OBS, VRChat, haptics, variables, audit log | New |

**Gaps to close before retiring:** chat-command skip (`!skip` for allowlisted users), the social ticker, portrait overlay layouts and a guided first-run check. Each becomes a PHASE5 item when work on it starts.

## Moving a user's settings

1. Install BetterYTS Stream Desktop (`.msi`, setup `.exe`, `.deb`, `.rpm` or `.AppImage`) and check the download against its `.sha256` file.
2. Console → **Moving from PearConnect? → Import**, then paste the PearConnect `.env`. This imports the Pear Desktop address and token (the token goes to the keychain), the TikFinity address and the BetterYTS Stream origin. The report lists everything that wasn't imported and why.
   PearConnect Desktop keeps its credentials encrypted by the operating system, so users of the desktop app should re-enter the Pear Desktop token or authorize again instead.
3. Connect Twitch again (BetterYTS uses its own sign-in), and set up YouTube with your own Google client if you use it.
4. Create or connect a BetterYTS Stream session; request rules now live there.
5. Run one test request before going live.

## Timeline

1. **Now:** both apps work. PearConnect gets security fixes only.
2. **Gaps closed + 0.5.0 published:** PearConnect's README and in-app notice point to BetterYTS Stream.
3. **Last PearConnect release** (owner's go): it shows a one-time notice with the steps above. No new features are added after it.
4. **Afterwards:** PearConnect's workflows stay for security rebuilds only; the code stays in `apps/pearconnect` for history.

## Notice text (draft)

> PearConnect is now **BetterYTS Stream**. It's a native app (no Electron) with the same song requests, plus automations, OBS, VRChat and the official YouTube API. Your PearConnect setup keeps working. When you're ready, install BetterYTS Stream and use **Import** in its console to bring your Pear Desktop and TikFinity settings over.
