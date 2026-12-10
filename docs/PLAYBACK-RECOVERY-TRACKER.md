# BetterYTS playback recovery tracker
Incident: BYTS-2026-12-VRC-01 | Opened 2026-12-10 | P0 | Status: implementation / review
Scope: October 10–December 10; focus November 16–December 10, 2026.

## Current handoff
Restore the BetterYTS-controlled VRChat backend first. The Worker redirects to canonical YouTube watch URLs; it does not control VRChat's bundled resolver. Preserve search v1 (20,000 baked slots), linking v2, thumbnail sheets, pagination, rooms, SEO and auth. Do not alter VRChat executables or bypass provider restrictions. Do not merge/deploy until validation and authorization.

| ID | Work | State |
|---|---|---|
| VRC-01 | Live HTTP and actual player baseline | BLOCKED: endpoint retrieval unavailable; runtime untested |
| VRC-02 | Isolate backend vs external resolver | ACTIVE: static boundary mapped |
| VRC-03 | Audit media player routing and protocol | REVIEW: source checked |
| VRC-04 | Repair redirect/cache defects | REVIEW: cache immutable search data, regenerate slots, reject invalid video payload |
| VRC-05 | Audit Durable Object pool | REVIEW: protect all batch slots against wraparound; minimum lifetime remains open |
| VRC-06 | Upstream error classification | TODO |
| VRC-07 | Backend implementation | REVIEW: commits below |
| VRC-08 | Regression tests | REVIEW: tests added; execution pending |
| VRC-09 | CI, deployment and rollback | TODO; no deployment |
| VRC-10 | Verify in-world playback on PC and Quest | BLOCKED: runtime access |
| VRC-11 | Track official VRChat resolver update | EXTERNAL |
| BE-01 | Separate liveness, redirect health, upstream and actual playback | TODO |
| BE-02 | Distinguish temporary metadata errors from missing videos | TODO |
| APP-01 | Web IFrame error and autoplay callbacks | QUEUED |
| APP-02 | Desktop error classification and identity | QUEUED |
| APP-03 | Android recovery, state, watchdogs and generations | QUEUED |
| APP-04 | MediaSession lifecycle / playback service | QUEUED |
| APP-05 | Stream/PearConnect playback confirmation | QUEUED |

## Evidence and implementation log
- Baseline Worker: [501504bb](https://github.com/foulfoxhacks/betteryts/commit/501504bb2134e7dde840131e0bc40415a40a49af).
- [In-world protocol](vrchat-protocol.md): search result slots are mutable; video redirects already use no-store.
- Search and pagination JSON previously cached slot IDs for 300 seconds. A ring reassignment during that time can make cached results resolve to different content.
- Within a single allocation batch, wraparound could evict a slot needed by another entry in that same batch.
- 2026-12-10: [68ced687](https://github.com/foulfoxhacks/betteryts/commit/68ced687bbc3e722187f110d2df232ddfa8146d0) caches upstream parsed results instead of slot-bearing JSON and validates video ID payload before redirect.
- 2026-12-10: [1428e1f5](https://github.com/foulfoxhacks/betteryts/commit/1428e1f57db4da096128e79ba4e30e2e517d55d2) reserves existing batch slots before new allocation.
- 2026-12-10: [56a11253](https://github.com/foulfoxhacks/betteryts/commit/56a112536326cbf1f13b145e894d21b9ede28d86) adds regression tests for ring collisions, invalid payloads and uncached slot-bearing search results.
- External: [VRChat resolver report](https://feedback.vrchat.com/bug-reports/p/update-bundled-yt-dlp-to-20261206), [upstream issue](https://github.com/yt-dlp/yt-dlp/issues/18123), [Nov 23 release](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23), [Dec 6 release](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.06). Community reports are not proof of universal failure.

## Acceptance gates
- [ ] npm test, npm run typecheck, npm run build pass on candidate SHA.
- [ ] Fresh search returns protocol v1, no-store, valid IDs and slots; slots redirect 302 to matching canonical watch URLs; thumbnail/page/link contracts unaffected.
- [ ] Test cached upstream result after slot reuse; check for no stale slot assignments.
- [ ] Verify /api/health, /vrc/info, /vrc/search, /v/{id}, /lucky and /vrc/p/{slot} with VRChat/Unity user agent and no automatic redirect following.
- [ ] Compare the same authorized test media via direct YouTube URL, BetterYTS stable redirect, fresh pool slot and authorized direct MP4 in VRChat (PC/Quest, AVPro/Unity); record client build, resolver version, error, first frame and audio.
- [ ] Record pre-deploy SHA, CI run, deployment ID, rollback and post-deploy checks.
- [ ] Separate backend restored from actual VRChat playback restored. Do not mark either verified without evidence.

## Current limitations
Live retrieval of BetterYTS endpoints failed from this environment (not proof of outage). No VRChat runtime or deployed Worker logs inspected. No actual playback or CI pass claimed. Existing baked slots can still expire between requests under heavy load; protocol-level lease/capacity decision remains open.
