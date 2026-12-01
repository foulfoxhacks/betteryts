# Stream Desktop — Phase 4 checklist (draft)

Same rules as [PHASE3.md](PHASE3.md) and [../HANDOFF.md](../HANDOFF.md):
- Short code.
- No new high-risk dependencies: run `tools/osv-check.py` on any lockfile change.
- Tick boxes in the same commit as the work, and push to `main`.

Design: [desktop-blueprint.md](desktop-blueprint.md) §3.4–§3.5, §5, §8.

Phase 4 goal: opt-in hardware and live VRChat input, with every safety rule in §8 tested. Nothing physical ships until the emergency stop and the consent gate work end to end.

## Steps

### Safety first
- [ ] **Emergency stop in the app:** `Governor::emergency_stop` exists in `bys-core`, but the app doesn't use it yet. Add a console button, a tray action and a global hotkey. Make scheduled actions cancellable: today `automation::dispatch` sleeps in plain threads, so they need a shared stop flag or a single scheduler thread. Running again needs a manual re-arm. Tests: a stop during a delay cancels the rest of the plan.
- [ ] **Audit log** (blueprint §7): an append-only JSONL file next to `chains.json`. Each line records the trigger source, chain, plan summary and governor decision, with chat text redacted. Rotate it by size.
- [ ] **Owner settings for limits:** per-output caps (intensity, duration, spacing, rate) and reject-vs-clamp in Settings, saved, and never raisable by chains, the API or viewers.

### VRChat
- [ ] **OSCQuery:** discover VRChat's OSC/OSCQuery service (mDNS `_oscjson._tcp` on loopback, or the known ports), then read the current avatar ID and its parameters. Handle avatar changes. Save output layouts per avatar. Prefer `std` plus `serde_json`; a new mDNS crate needs an OSV check and a stated reason.
- [ ] **Live input** (§3.5): watch incoming OSC parameters with deadzone, scale, normalize and smoothing, and accept contact parameters with zone include/exclude. Two modes: **follow** (output tracks input) and **trigger** (fires on crossing a threshold, re-arms below it). Input becomes `osc_input` events or a follow stream, both through the governor.

### Haptics (behind §8)
- [ ] **Consent and age gate:** the haptics section stays hidden until the owner confirms they are an adult and that they control the device.
- [ ] **Intiface / Buttplug** (vibrate, rotate, oscillate, linear) over its local WebSocket. Outputs start disabled and owner-only. Every action ends with an explicit stop. A disconnect counts as stopped.
- [ ] **Electrical outputs** (PiShock, DG-LAB) are off by default. Enabling one needs a confirmation that names the device; the default ceiling is low, and a separate "audience may trigger" switch gates viewer events. These ship last and only with tests for every rule.
- [ ] OwO / GiggleTech: only after the above is proven.

### Integrations
- [ ] **Local API `GET /v1/events`** (SSE, read-only): automation outcomes and source events with chat text redacted unless the owner opts in. Bound the number of clients and the buffer.
- [ ] **Variables and counters** (§3.3, carried over from Phase 3): persisted, e.g. a gift goal, usable in conditions and text templates.
- [ ] **Editor:** editing branch / random / repeat steps (they're read-only now).
- [ ] **Paid requests:** only after a provider choice and a legal review by the owner. Nothing is built before then.

### Release
- [ ] **Release 0.4.0:** tag `stream-desktop-v0.4.0`, verify the draft's checksums, and publish when the owner says so.
- [ ] **Docs:** blueprint §9 Phase 4 ✅; start `PHASE5.md` (signing, updater, more packages, retiring PearConnect Desktop).

## Carried from Phase 3 (verification with the owner)

- OBS, VRChat OSC, YouTube official API and TikFinity gift/like/follow/share fields haven't been verified against the real apps yet.
