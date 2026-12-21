# BetterYTS by FoulFoxHacks

**YouTube search without the junk.** An ad-free YouTube search API, a clean front page, and VRChat-ready search links, all running on one Cloudflare Worker.

BetterYTS by FoulFoxHacks — created by Sammy The Femboy Puppy.

> "Ad-free" means ad-free **search results**: ad slots and promoted videos are removed from what
> BetterYTS returns. Videos still play from YouTube (in YouTube's embedded player on the web, or
> through your VRChat video player), and YouTube may show its own ads there.

```
https://yts.foulfoxhacks.dev/search?q=lofi hip hop
```

Paste that into a VRChat video player and it plays the top result. Open it in a browser and you get the results page.

## Feature status

| Status | Features |
|---|---|
| **Available** | Search page and JSON API, search operators, VRChat redirect links (`/search`, `/<query>`, `/v/{id}`), video details with SponsorBlock, DeArrow and Return YouTube Dislike, playlists and channels, transcripts, lyrics, browser library (playlists, queue, history, subscriptions, stored in your browser only), backup and restore, watch parties, ProTV playlist files, public Spotify playlist import, OpenAPI spec |
| **Available: VRChat packages 1.0.1** | In-world search panel, ProTV connector, editor tools ([install guide](docs/vrchat-install.md)) |
| **Beta** | Community plugins (sandboxed; Player and Look categories only), BetterYTS Music Android app (sideload builds with an in-app updater; not on Google Play yet) |
| **Needs your account, limited access** | Sign in with Google (YouTube library import) and Sign in with Spotify (private playlists, Liked Songs): both apps are in their providers' testing or development mode, so only accounts the maintainer has added can sign in until the apps are approved |
| **Testing only** | TikTok linking: the TikTok app is in TikTok's sandbox, so only TikTok accounts added as testers can sign in (the page says so) |
| **Server ready, not in a released world package** | In-world linking v2 (send playlists to a world with an activation code, save for 30 days) |

Self-hosting? Google sign-in needs `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, TikTok needs the
`TIKTOK_*` keys and secrets (see [Develop & deploy](#develop--deploy)); without them those features hide themselves.

## Why it's better than u2b.cx

| | u2b.cx | BetterYTS |
|---|---|---|
| Search → redirect for VRChat | ✅ | ✅ (`/search?q=`, `/search?=`, `/search?term`, `/<term>`) |
| Pick the nth result | — | `&n=2` |
| Skip Shorts / upcoming streams | — | ✅ by default |
| Length / date / sort / 4K / live filters | — | `&maxlen=600`, `&upload=week`, `&sort=views`, `&features=4k` |
| Paste a YouTube link as the query | — | Goes straight to that video |
| Ad & promo results stripped | — | ✅ ad slots, promoted videos, Shorts shelves and "People also watched" filler removed |
| JSON API | — | `/api/search`, `/api/video/{id}` and more, CORS-enabled |
| SponsorBlock | — | Segments in the API; auto-skip in the web player |
| DeArrow | — | Community titles & thumbnails |
| Return YouTube Dislike | — | Likes & dislikes in the API and player |
| Web front page | — | Search, filters, autocomplete, infinite scroll, privacy-enhanced player |
| Runs on | A server | Cloudflare's edge, with responses cached per city |

## Endpoints

| Endpoint | What it does |
|---|---|
| `GET /search?q=…` | VRChat and other media players get a `302` to the top video. Browsers get the results page. Add `&lucky` to always redirect. |
| `GET /lucky?q=…` (`/go`, `/play`) | Always `302` to the top video |
| `GET /<anything>` | u2b.cx-style shortcut, e.g. `/never gonna give you up`. Media players (VRChat, AVPro, yt-dlp) jump to the top video; browsers and search crawlers get the on-site results page (add `?lucky=1` to jump) |
| `GET /v/{id}` | `302` to a video by ID |
| `GET /api/search?q=…` | Ad-free JSON results with pagination (`next` → `?page=`) |
| `GET /api/video/{id}` | Details + SponsorBlock + Return YouTube Dislike + DeArrow |
| `GET /api/segments/{id}` | SponsorBlock segments (uses the privacy-preserving hash-prefix API) |
| `GET /api/dislikes/{id}` | Return YouTube Dislike votes |
| `GET /api/branding/{id}` / `?ids=a,b,c` | DeArrow titles and thumbnails |
| `GET /api/suggest?q=…` | Autocomplete (`format=opensearch` for browser search bars) |
| `GET /api/playlist/{id}` | A YouTube playlist's videos, paginated |
| `GET /api/channel/{id or @handle}?tab=videos\|live\|shorts\|playlists` | Channel details and videos |
| `GET /api/rooms/new`, `/api/rooms/{code}`, `WS /api/rooms/{code}/ws` | Watch-party rooms (synced playback, shared queue) |
| `GET /room/{code}` | VRChat players: 302 to what the room is playing now |
| `GET /vrc/search?q=`, `/vrc/p/{slot}`, `/vrc/info` | In-world search for the VRChat packages ([protocol](docs/vrchat-protocol.md)) |
| `GET /vrc/search?src=open&q=`, `/vrc/report/{source}/{ok\|fail}` | Open videos (PeerTube) for worlds, and anonymous "did it play" counts ([protocol](docs/vrchat-protocol.md#open-videos-srcopen)) |
| `GET /status`, `/api/status` | Server status: search, world links, playback reports from worlds, VRChat |
| `GET /vrc/protv.playlist?q=…` or `?list=…` | ProTV playlist file from a search or YouTube playlist |
| `GET /api/transcript/{id}?lang=` | A video's captions as timed lines |
| `GET /api/spotify?url=…`, `/api/match?track=&artist=&duration=` | Read a public Spotify playlist/album; match a song to its YouTube video |
| `GET /vrc/live/{name}`, `/api/stream/v1/venues/{name}` (+ `/chat`, `/socket`) | BetterYTS Stream in a VRChat world: chat wall, `!play` requests from Twitch or bots, Spotify track links matched to YouTube ([guide](docs/stream/vrchat-world.md)) |
| `GET /vrc/community/{name}` | A world's community wall: Discord member counts (public invite data, left out when unavailable), announcement and events ([guide](docs/stream/vrchat-world.md#community-wall)) |
| `GET /vrc/whitelist/{name}` | A world's Discord-verified members as scrambled name codes, kept with the world's own Discord app ([guide](docs/stream/vrchat-world.md#verified-members-discord-whitelist)) |
| `GET /vrc/link/start/{service}`, `/vrc/l/{a}`, `/vrc/k/{b}`, `/vrc/forget` | In-world account linking v2 ([protocol](docs/vrchat-protocol.md#linking)) |
| `GET /api/inworld/check`, `POST /api/inworld/complete`, `POST /api/inworld/library` | The site side of linking: check a code, send playlists, view/delete a saved world library |
| `GET /auth/google/*`, `/auth/spotify/*`, `/api/auth/config` | Sign-in brokers (PKCE; tokens are never stored) and which ones are set up |
| `GET /api/ecosystem`, `/api/health`, `/api/openapi.json` | Every project's version, service health + build, the OpenAPI 3.1 spec |
| `GET /app/update.json` | BetterYTS Music's in-app updater manifest (the APK is served next to it) |

Search queries accept operators everywhere (site, API and VRChat URLs): `channel:@name`, `-channel:name`, `-word`, `-shorts`, `shorts:only`, `duration:long`, `sort:date`, `upload:week`, `is:4k`, `after:2026-01-01`. See [/docs#operators](https://yts.foulfoxhacks.dev/docs#operators).

### On the website

- **Library** (stored in your browser): queue with autoplay-next, favorites, watch history, your own playlists with share links and ProTV export.
- **Channel and playlist pages**, ad-free, with "Play all", "Shuffle" and "Add all to queue".
- **Chapters** from the description (or SponsorBlock's community chapters), shown on the timeline and searchable. Optional captions.
- **Watch parties**: everyone sees the same video at the same time (server-scheduled starts, clock sync, drift correction), with a shared queue and a VRChat follow link.
- **Search operators**, **hidden channels and words** (Settings), and a **searchable transcript** in the player.
- **Send to phone / VR**: a QR code that opens the video here at the current time, a short `/v/{id}` link for VRChat, or a watch party VR can follow.
- **Imports**: Spotify playlists (public links, or Sign in with Spotify for private ones and Liked Songs) and your YouTube library (Sign in with Google; the token is revoked straight after).
- **Send music to a VRChat world** (`/inworld/{service}/auth`): enter the world's code, pick playlists; just this visit by default, or saved for 30 days.
- **Plugins** grouped into categories, plus sandboxed **community plugins** (Player and Look only).
- **Backup**: export/import settings, library and plugins; the same file works in the Music app.
- **Privacy**: [/privacy](https://yts.foulfoxhacks.dev/privacy) says what's kept and for how long.

### VRChat packages

The [FoulFoxHacks VCC listing](https://vpm.foulfoxhacks.dev) ships an in-world search panel, a ProTV adapter and editor tools.
Source: [foulfoxhacks/betteryts-vrchat](https://github.com/foulfoxhacks/betteryts-vrchat).

### Captions

YouTube now requires an attestation token for captions and transcripts, which server-side code can't produce. BetterYTS
doesn't fake it: the player can show YouTube's own captions, and chapters are used for in-video search instead.

Redirect options: `n`, `shorts`, `live`, `minlen`, `maxlen`, `sort`, `duration`, `upload`, `features`, `to` (`watch` · `youtu.be` · `embed` · `music`), `hl`, `gl`.
Full reference: [`/docs`](https://yts.foulfoxhacks.dev/docs) (source in [`docs.html`](docs.html)).

### How `/search` tells VRChat from a browser

Browsers send `Sec-Fetch-Dest: document` on page loads. yt-dlp (which VRChat uses), AVPro, Unity and ExoPlayer don't. Requests without that header get the redirect. `&lucky` forces it.

### About "ad block"

- **Search results:** ad slots, promoted videos, sponsored shelves and filler shelves are removed on the server. Every response reports what it removed under `blocked`.
- **VRChat:** VRChat plays the stream that yt-dlp pulls out, so YouTube's video ads never play there.
- **Web player:** the page has no ads or trackers, uses `youtube-nocookie.com`, and SponsorBlock skips in-video sponsor reads. YouTube can still put its own ads inside the embedded player. No web page can block those; use a browser extension like uBlock Origin.

### VRChat note

VRChat only plays links from its trusted list unless **Allow Untrusted URLs** is on (Settings → Comfort & Safety). That applies to every custom search domain, u2b.cx included. If you want a link that works with that setting off, use the player's **Copy for VRChat** button. It gives you a plain `youtube.com` link.

## SEO & crawlability

- Every page has a canonical URL, a description, keywords, author/publisher, Open Graph + Twitter cards (`public/brand/og-image.png`) and Schema.org JSON-LD. The home page declares a `SearchAction`, so search engines can offer a sitelinks search box.
- Search and watch URLs (`/?q=…`, `/?v=…`) are rewritten by the Worker with their own `<title>` and `noindex, follow`, so thin result pages never compete with the home page.
- API responses and redirects send `X-Robots-Tag: noindex`, and so do build assets and icons (see `public/_headers`).
- [`robots.txt`](public/robots.txt) allows search and social crawlers, blocks dedicated AI-training crawlers, and publishes Content Signals (`search=yes, ai-train=no`).
- [`sitemap.xml`](public/sitemap.xml) is for search engines, [`/sitemap`](sitemap.html) is the visual map for people, and [`llms.txt`](public/llms.txt) is a plain-language summary for AI tools.
- [`opensearch.xml`](public/opensearch.xml) lets browsers add BetterYTS as a search engine, with live suggestions.

Brand images (favicons, app icons, OG card) are generated from Sammy's art in `public/brand/`.

## Project layout

```
src/index.ts          Worker: router, redirects, JSON API
src/lib/innertube.ts  YouTube InnerTube client (+ HTML fallback), search-filter protobuf encoder
src/lib/parse.ts      Results parser: walks the response tree and drops ad/promo renderers
src/lib/addons.ts     SponsorBlock, DeArrow, Return YouTube Dislike, autocomplete
src/lib/query.ts      Pulls the search term out of every URL shape
src/lib/operators.ts  Search operators (channel:, -word, -shorts, duration:, after:, …)
src/lib/transcript.ts Captions as timed lines
src/lib/spotify.ts    Spotify embed reader and YouTube match scoring
src/lib/google.ts, spotify-auth.ts  Sign-in brokers (PKCE)
src/lib/ecosystem.ts, openapi.ts    /api/ecosystem and /api/openapi.json
src/rooms/            Watch-party Durable Object and protocol
src/vrc/              In-world search pool, thumbnail sheets, account linking (links*.ts)
index.html, web/      Front page (vanilla JS, no framework): app.js, accounts.js (sign-ins),
                      backup.js, plugins.js (+ public/plugin-sandbox.html), qr.js, room.js
docs.html, ecosystem.html, privacy.html, sitemap.html   Other pages
public/               favicon, _headers (CSP, HSTS, caching), robots.txt, media/ (hero video)
cloudflare.config.ts  Worker config (custom domain, vars)
test/                 Unit tests (node --test)
```

## Monorepo: BetterYTS Stream and PearConnect

This repository is also home to **BetterYTS Stream**, the successor to PearConnect inside BetterYTS (preview):

- `src/stream/`: the Stream API (`/api/stream/v1`) and its queue Durable Object `StreamSession`.
- `stream/`: the `/stream` hub (docs, API reference, request form) and `/stream/overlay`. Both are noindex and kept out of the sitemap until launch; see [docs/stream/seo.md](docs/stream/seo.md).
- `apps/pearconnect/`: PearConnect Desktop, CLI, relay and website, imported with full history. It installs and tests on its own (`cd apps/pearconnect && npm ci --ignore-scripts && npm test`), and its CI is `.github/workflows/pearconnect-*.yml`.
- Audit, parity matrix and what's still open: [docs/stream/audit.md](docs/stream/audit.md).

The Worker still deploys from the root with `npm run deploy`. Changes only under `apps/` don't run the Worker CI.

## Develop & deploy

Needs Node.js 22.23+ / 24.22+ and the [`cf` CLI](https://developers.cloudflare.com/cf/) (installed as a dev dependency).

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # unit, Durable Object and route tests (Node's built-in SQLite, no extra packages)
npm run typecheck
npm run deploy     # builds and deploys to yts.foulfoxhacks.dev
```

If `cf` can't reach Cloudflare (IPv6 trouble on some networks), deploy with
`$env:NODE_OPTIONS="--dns-result-order=ipv4first"; npx cf deploy` (PowerShell).

**Releasing BetterYTS Music:** every passing build of `foulfoxhacks/betteryts-music`'s main branch
publishes a GitHub Release (signed sideload APK, `SHA256SUMS.txt`, `BUILD-INFO.txt`).
`/app/update.json` is built from the latest one (`src/lib/app-update.ts`; the `AppRelease` Durable Object checks every 10 minutes) and the
APK streams through a link pinned to its release (`/app/BetterYTS-Music-latest.apk` is always the newest); nothing here needs redeploying. When GitHub
refuses (429s, about a minute at a time) it retries after 75 seconds and phones keep getting the last good manifest; `X-Update-Miss` says why a check failed. Installed sideloaded apps
pick the update up within a few hours.

CI (`.github/workflows/ci.yml`) runs the typecheck, tests, a production build, a front-end syntax
check, `npm audit` and a secret scan on every pull request. It never deploys.

**Bindings and secrets** (`cloudflare.config.ts` declares the bindings; secrets are set with the
`cf` CLI, never committed):

| Name | Kind | Needed for |
|---|---|---|
| `VRC_POOL`, `VRC_LINKS`, `ROOMS` | Durable Objects (SQLite) | In-world search pool, linking, watch parties |
| `ASSETS`, `IMAGES` | Static assets, Images | Pages; in-world thumbnail sheets |
| `YT_CLIENT_VERSION`, `DEFAULT_HL`, `DEFAULT_GL` | Text | YouTube requests |
| `SPOTIFY_CLIENT_ID` | Text (public) | Sign in with Spotify (PKCE, no secret) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Secrets | Sign in with Google (off if unset) |
| `TIKTOK_MODE` | Text: `sandbox` (default) or `live` | Which TikTok app to use. Leave on `sandbox` until TikTok approves the app |
| `TIKTOK_SANDBOX_CLIENT_KEY` / `TIKTOK_CLIENT_KEY` | Text (public) | TikTok linking |
| `TIKTOK_SANDBOX_CLIENT_SECRET` / `TIKTOK_CLIENT_SECRET` | Secrets | TikTok linking (off if unset) |

**Rolling back:** every deploy is a Worker version. `cf workers deployments list` shows them;
`cf workers deployments create` sends 100% of traffic back to an earlier version (check its
options with `cf schema`). Or check out the previous commit and `npm run deploy` it. Durable Object schema changes in this
repo only add tables and columns, so older code keeps working on newer storage.

`npm run deploy` attaches the custom domain `yts.foulfoxhacks.dev` from `cloudflare.config.ts`. The `foulfoxhacks.dev` zone has to be on the same Cloudflare account.

If YouTube ever starts rejecting searches, bump `YT_CLIENT_VERSION` in `cloudflare.config.ts` to the current `INNERTUBE_CLIENT_VERSION` from youtube.com's page source.

## Credits & licenses

- Home background video: [Ceos_Stock](https://pixabay.com/users/ceos_stock-13890949/) on [Pixabay](https://pixabay.com/) (Pixabay Content License).

- Code: MIT © FoulFoxHacks
- [SponsorBlock](https://sponsor.ajay.app) and [DeArrow](https://dearrow.ajay.app) data: CC BY-NC-SA 4.0 (non-commercial, with attribution)
- Dislike estimates: [Return YouTube Dislike](https://returnyoutubedislike.com)
- Not affiliated with YouTube or Google.
