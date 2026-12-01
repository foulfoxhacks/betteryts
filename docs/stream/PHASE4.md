# Stream Desktop — Phase 4 checklist (draft)

Same rules as [PHASE3.md](PHASE3.md) and [../HANDOFF.md](../HANDOFF.md):
- Short code.
- No new high-risk dependencies: run `tools/osv-check.py` on any lockfile change.
- Tick boxes in the same commit as the work, and push to `main`.

Design: [desktop-blueprint.md](desktop-blueprint.md) §3.4–§3.5, §5, §8.

Phase 4 goal: opt-in hardware and live VRChat input, with every safety rule in §8 tested. Nothing physical ships until the emergency stop and the consent gate work end to end.

## Steps

### Safety first
- [x] **Emergency stop in the app:** console button, tray menu item, and `POST /v1/stop` on the local API (bind it to a Stream Deck button or a hotkey tool; a built-in global hotkey needs `tauri-plugin-global-shortcut`, a new crate, and is left out for now). The stop calls `Governor::emergency_stop` and bumps a stop generation, so actions still waiting on a delay are dropped (`automation::schedule`, tested). Re-arming is only possible from the console.
- [x] **Audit log** (blueprint §7): `app/src/audit.rs`, append-only `audit.jsonl` next to `chains.json`. One line per chain outcome: time, platform, event kind and ID, chain, decision, governor reason, planned outputs. Emergency stops and re-arms are logged too. Chat text, names and user IDs are never written. It rotates at 1 MB to `audit.1.jsonl`, keeping one old copy.
- [x] **Owner settings for limits:** `settings.outputLimits` (per output: on, viewers may trigger, rate, spacing, level, duration, clamp), bounded on load (rate ≤ 600/min, durations ≤ 10 min, level 0–1, NaN → 0). The device class (physical / electrical) always comes from the built-in limits. Changes apply to the live governor without losing rate history. The Automations view has a Safety limits card (on / viewers / per minute). Only the console's `set_output_limits` command writes them; the local API and chains have no path to them.

### VRChat
- [x] **Avatar discovery:** `app/src/vrchat_in.rs`, off by default (console switch "VRChat"). It listens on `127.0.0.1:9001` (loopback senders only). On `/avatar/change` it reads that avatar's OSC config file (`LocalLow\VRChat\VRChat\OSC\usr_*\Avatars\avtr_….json`; the ID is validated before it's used in a path; 1 MB cap; BOM tolerated) and gets the avatar name and its parameters with type and whether they can be set. `/avatar/parameters/*` values are kept, up to 512. Command: `vrchat_avatar`. Not yet tried against a running VRChat.
- [x] **OSCQuery service:** `app/src/oscquery.rs`, behind the console's "Share" switch next to VRChat input. It runs an mDNS responder on UDP 5353 (`socket2` for the shared port; it was already in the tree via Tauri). The responder answers `_oscjson._tcp` / `_osc._udp` questions and announces at start with PTR / SRV / TXT and A 127.0.0.1. A loopback HTTP server answers `?HOST_INFO` and the `/avatar` tree. VRChat then sends to our own UDP port, and other OSC apps keep 9001. The DNS parser is bounded (size, labels, pointer jumps; tested). Note: like VRChat's own OSCQuery, the announcement is visible on the local network (it points at 127.0.0.1). Not yet tried against a running VRChat.
- [x] **Per-avatar layouts:** each live input rule takes an optional `avatars` list of avatar IDs (empty = every avatar). Rules for other avatars are skipped, so changing avatars switches the active set (tested). The console shows the current avatar ID on hover.
- [x] **Live input** (§3.5): `bys_core::input` (pure, tested) + `inputs.json` (schema 1, ≤ 64 rules, validated). A rule watches parameter names or `Prefix*` zones minus excludes and takes the strongest value. Then deadzone → normalize → scale → smoothing (EMA). **Trigger** mode fires `osc_input` events (platform `vrchat`, *audience* origin, since other players can touch contacts) and re-arms below `rearm`. **Follow** mode sends the level to an output (`vrchat.param:Name`) as a one-action plan checked by the governor. The Automations view has a JSON rules card and a "VRChat input rule" trigger. Not yet tried against a running VRChat.

### Haptics (behind §8)
- [x] **Consent and age gate:** `settings.haptics.consent` is set only by the console's `set_haptics` command, which needs both "I am an adult" and "I own and control the device". Without consent, physical outputs are forced off in the governor whatever the limits say, and the Intiface address is cleared. Withdrawing consent stops every device. The UI shows the haptics controls only after consent.
- [x] **Intiface / Buttplug (vibrate):** `app/src/intiface.rs`, Buttplug v3 over a loopback WebSocket (tungstenite is already in the tree), with one short connection per action: handshake → device list → `ScalarCmd` to every vibrator → wait (cancelled by the emergency stop) → explicit `StopAllDevices`. Intiface also stops devices when a client disconnects. The `intiface` output uses physical limits (off by default, owner-only, level ≤ 0.3, ≤ 2 s, 1 s spacing, 10/min). It only accepts governor-checked `Level` commands, so text can't carry a level (tested). Live-input follow sends 1 s levels. Emergency stop sends `StopAllDevices`. Also `intiface.rotate`, `intiface.oscillate` (ScalarCmd) and `intiface.linear` (LinearCmd: the level is the position, reached over the duration). All of them are physical outputs with the same consent, limits, level-only and explicit-stop rules (tested). Not yet tried against a running Intiface.
- [ ] **Electrical outputs** (PiShock, DG-LAB) are off by default. Enabling one needs a confirmation that names the device; the default ceiling is low, and a separate "audience may trigger" switch gates viewer events. These ship last and only with tests for every rule.
- [ ] OwO / GiggleTech: only after the above is proven.

### Integrations
- [x] **Local API `GET /v1/events`** (SSE, read-only): it streams the same redacted lines as the audit log (chain outcomes, emergency stop / re-arm; no chat text, names or user IDs). The usual host / Origin / token checks apply. At most 4 listeners, each with a 64-line bounded queue (slow listeners miss lines), and a ping every 15 s. A stream ends when the API is turned off.
- [x] **Variables and counters** (§3.3): the engine keeps up to 100 numeric variables (names 1–32 of `A-Z a-z 0-9 _`, finite values, bounded to ±1e12). Chains change them with `var.set` / `var.add` actions (`Set { name, value }`). Those are governed outputs (120/min by default), and their effects apply only when the governor accepts the plan, before the next chain runs, so a "goal reached" chain sees the new count. Conditions read `var.<name>` (missing = 0). Text steps fill `{actor.name}`, `{amount}`, `{var.gifts}`, … (any condition field; capped at 500 characters). Values persist in `variables.json`, written atomically only when they changed. The Automations view has an "Add to variable" step and a Variables card for resetting goals.
- [x] **Editor:** the steps built so far can be wrapped in **repeat × N** (2–100), **pick one at random** (equal weights) or **only if amount ≥ X**, and blocks nest. Every chain has an **Edit** button that loads it back into the form. A trigger the form can't show (several kinds, other conditions) is kept as imported. The list and preview describe nested steps line by line. A Rust test parses the editor's exact nested JSON and plans it.
- [ ] **Paid requests:** only after a provider choice and a legal review by the owner. Nothing is built before then.

### Release
- [ ] **Release 0.4.0:** version 0.4.0; tag `stream-desktop-v0.4.0` builds the **draft**; verify its checksums; publish when the owner says so. _Draft built from `55a4b27`; the `.msi`, setup `.exe` and `.deb` match their `.sha256` files (2026-12-01). Waiting on the owner to publish._
- [x] **Docs:** blueprint §9 Phase 4 status (software done; owner-gated items marked as waiting); [PHASE5.md](PHASE5.md) started.

### Waiting on the owner
- [ ] OwO / GiggleTech and electrical outputs (PiShock, DG-LAB): not built until the owner decides and the haptics are proven on real hardware.
- [ ] Paid requests: provider choice and legal review.
- [ ] Live checks with VRChat, Intiface, OBS and YouTube.

## Carried from Phase 3 (verification with the owner)

- OBS, VRChat OSC, YouTube official API and TikFinity gift/like/follow/share fields haven't been verified against the real apps yet.
