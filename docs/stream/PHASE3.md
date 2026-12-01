# Stream Desktop — Phase 3 checklist (autopilot resume point)

Same rules as [PHASE2.md](PHASE2.md) and [../HANDOFF.md](../HANDOFF.md):
- Short code.
- No new high-risk dependencies: run `tools/osv-check.py` on any lockfile change.
- Tick boxes in the same commit as the work, and push to `main`.

Design: [desktop-blueprint.md](desktop-blueprint.md) §3.3–§3.5, §5, §8.

Phase 3 goal: creators automate scenes, avatars and chat responses without code.

## Steps

- [x] **Chain storage:** `chains.json` (schema 1) next to settings; optional `serde` feature on `bys-core` (core stays dependency-free); load validates size (512 KB), nesting (serde_json limit) and engine rules (IDs, conditions); atomic save; the engine reloads live. Commands `chains_get` / `chains_save` (also used for import).
- [x] **Chain editor UI (simple):** the Automations view lists chains (on/off, delete) and builds "when event [on platform] [amount ≥ N] [cooldown]: show text / wait" chains, with a dry-run timeline preview. Advanced imported chains (branch / random / repeat) are kept as-is and shown read-only. Text is set with `textContent` only. A Rust test parses the editor's exact JSON. Branch / random / repeat editing comes later.
- [x] **Outputs:** `console` (last trigger in the console, Discord and overlay), `twitch.chat` (via the Replies switch and its 1.5 s limit; governor 20/min) and `overlay.alert` (8 s line on the local overlay; governor 60/min). The editor has a where-to-show picker.
- [x] **OBS:** `bys-obs`, an obs-websocket v5 client: loopback only, one short connection per action, v5 SHA-256 login (pinned to an independently computed value), password in the keychain. Automation outputs `obs.scene` (scene name, governor 10/min) and `obs.text` ("Source|text", 30/min). Console has an OBS switch and a password field; the editor has the new outputs. No new crates (sha2, data-encoding and tungstenite are already in the tree). Not yet verified against a running OBS.
- [x] **VRChat OSC output:** typed avatar parameters and the chatbox via `bys-osc` over UDP to `127.0.0.1:9000`; values range-checked; governor limits per parameter. _(UDP round trip tested; not yet tried against a running VRChat.)_
- [x] **Local API** (blueprint §5): `local_api.rs`, std `TcpListener` on `127.0.0.1:47824`, off by default (console switch). Bearer token (256-bit) in the keychain, copy / rotate in the console; Host must be a loopback name; requests with an `Origin` header are refused; no CORS; bodies ≤ 8 KiB, no chunked bodies. `GET /v1/info`, `GET /v1/chains` (chains whose trigger listens for `external`, the "Local API call" event in the editor), `POST /v1/chains/{id}/run` with `{"text","amount","fields"}`: an owner event (`local` / `external`) that still needs the chain's trigger to match, then cooldowns and the governor (`Engine::handle_chain`), plus 30 API runs per minute. `GET /v1/events` (SSE) is left for Phase 4.
- [x] **YouTube Live (official):** `bys-youtube` (no new crates: ureq is already in the tree) + `app/src/youtube.rs`. Data API v3 `liveBroadcasts` / `liveChat/messages` with the read-only scope, OAuth device flow with the streamer's own Google client (secret and refresh token in the keychain, access token in memory only), quota pacer (9,000 units/day, spread over ≥ 6 h, honours `pollingIntervalMillis`, stops on `quotaExceeded` until the Pacific reset). Chat commands become requests; Super Chat / Sticker → `cheer`, memberships → `subscribe`, gifted memberships → `gift`. Setup guide: [youtube.md](youtube.md). `workers/youtube-chat` (unofficial scraper for PearConnect) is unchanged. _Not yet verified against a live broadcast (needs the owner's Google client)._
- [ ] **Release 0.3.0:** version 0.3.0 in `Cargo.toml` and `tauri.conf.json`; tag `stream-desktop-v0.3.0` builds the **draft** pre-release; verify its checksums; publish when the owner says so. _Draft built from `a8d5221` (2026-12-01). The `.msi`, setup `.exe` and `.deb` match their SHA-256 files. Waiting on the owner to publish._
- [x] **Docs:** blueprint §9 Phase 3 ✅; [PHASE4.md](PHASE4.md) drafted (emergency stop and audit log first, then OSCQuery, live input, haptics behind the governor, paid requests after legal review).
