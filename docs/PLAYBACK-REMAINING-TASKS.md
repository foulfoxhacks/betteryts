# BetterYTS / VRChat Playback — Remaining Tasks

**Incident:** BYTS-2026-12-VRC-01  
**Last updated:** 2026-12-16  
**Priority:** Restore and prove the playback path, not just backend HTTP health.  
**Scope:** BetterYTS Worker/API, VRChat protocol, BetterYTS Music desktop/Android clients, and the external VRChat YouTube resolver.

## Current verified position

- [x] Backend repair phases 1–9 merged.
- [x] PR #29 merged: production deployment preflight, exact `workerd` install-script approval, diagnostic-file ignore, and regression tests.
- [x] PR #30 merged: extended diagnostic contracts for capacity, slot bounds, thumbnail response and pagination.
- [x] PR #30 PR CI, provenance and live-smoke workflows passed.
- [x] PR #30 merge SHA: `b75123004eee7f30f00025042070345a74958e74`.
- [x] Latest observed production Worker build: `fd0c40b`, version `1.1.1`.
- [x] Live HTTP smoke artifact: [run 48584091213](https://github.com/foulfoxhacks/betteryts/actions/runs/48584091213).
- [x] Main-branch CI after PR #30: [run 48584504153](https://github.com/foulfoxhacks/betteryts/actions/runs/48584504153).
- [ ] Actual VRChat in-world video and audio playback is **not verified**.

### What the latest live smoke actually proved

At `2026-12-10T15:44:28.768Z`, the live smoke reported:

| Check | Result |
|---|---|
| Worker liveness | PASS — HTTP 200 |
| Pool readiness | PASS — HTTP 200 |
| Pool capacity endpoint | PASS — HTTP 200 |
| Protocol information | PASS — v1, 20,000 slots |
| Stable video redirect | PASS — HTTP 302 |
| Lucky ID redirect | PASS — HTTP 302 |
| Fresh search and slot | NOT CHECKED |
| Thumbnail sheet | NOT CHECKED |
| Next page | NOT CHECKED |
| Actual VRChat playback | NOT CHECKED |

Capacity snapshot: `size=20000, used=20000, free=0, recent60s=0, recent600s=9`.

**Interpretation:** the ring was fully assigned at the time of the snapshot, but the Worker and pool-readiness checks passed. A full ring is not by itself proof of exhaustion: slots are reused. The recency counters represent distinct currently assigned slots refreshed in the window, not request rate, unique users, eviction rate, or a guaranteed remaining lifetime.

PR #30's live smoke used its default no-search mode. The extended search, thumbnail and pagination checks still need a deliberate run. The thumbnail check verifies HTTP status, content type, cache policy and JPEG boundary markers; it is not a full image decode or visual-quality test.

## P0 — Prove the complete backend-to-player path

### VRC-01 — Run extended live HTTP diagnostics

**Status 2026-12-12:** all checks below passed against production build dcd4b7e (see the recovery tracker, phase 12).

- [x] Run the diagnostic with a real search query and the observed production build.
- [x] Confirm search returns a valid result ID and slot.
- [x] Confirm that slot redirects to the matching canonical YouTube watch URL.
- [x] Confirm the thumbnail-sheet slot returns JPEG with `no-store`.
- [x] Confirm the next-page slot returns valid protocol-v1 JSON when a continuation is present.
- [ ] Save the JSON report as `vrchat-diagnostics.json` and record any provider 403/429/503 separately from a genuine missing-video result.

PowerShell one-line command (from `C:\Development\betteryts`):

```powershell
& "C:\Program Files\nodejs\node.exe" scripts/check-vrchat-playback.mjs dQw4w9WgXcQ --search "lofi hip hop" --expect-build fd0c40b | Tee-Object -FilePath vrchat-diagnostics.json
```

This is a read-only diagnostic except that a search allocates ordinary public protocol slots. It does not download media or prove in-world playback. If production has legitimately changed since this document, first read `/api/health` and use the reported build rather than weakening the build check.

### VRC-02 — Perform the controlled VRChat playback comparison

**Status 2026-12-16:** outside VRChat, the bundled yt-dlp (2026.08.19) fails direct YouTube URLs and BetterYTS slots alike (tracker, phase 13). Run `npm run check:resolver` before each in-world test to know whether the resolver works that day. The in-world checks below are still open.

- [ ] Use the same authorized test video for every comparison.
- [ ] Test direct YouTube URL in VRChat.
- [ ] Test BetterYTS stable redirect: `https://yts.foulfoxhacks.dev/v/<VIDEO_ID>`.
- [ ] Run a fresh BetterYTS in-world search and test its newly assigned slot immediately.
- [ ] If permitted by the world/player and media rights, test an authorized direct MP4 as a control.
- [ ] Test on PC and Quest separately where available.
- [ ] Compare AVPro and Unity Video Player implementations where the test world exposes both.
- [ ] Record first-frame result, audio result, startup delay, exact player error, VRChat client build, platform, world and player type.
- [ ] Capture sanitized VRChat logs around the failed request; remove cookies, tokens, authorization headers and signed CDN URLs.

**Diagnosis guide**

| Observation | Most likely area to investigate next |
|---|---|
| Direct YouTube and BetterYTS both fail in the same player | VRChat resolver, embed policy, client or platform |
| Direct YouTube works but BetterYTS redirect fails | Redirect / resolver interaction |
| Stable redirect works but a fresh slot fails | BetterYTS pool, slot mapping or in-world protocol |
| Search fails but known stable ID works | Upstream search/provider path |
| One world/player works and another fails | World/player implementation |

These are triage clues, not proof by themselves. Record the actual result before assigning root cause.

### VRC-03 — Establish the external resolver boundary

- [x] Record the exact VRChat client version/build on PC: 2026.4.2p3, build 1956.
- [ ] Record it on Quest.
- [x] Check whether the client has received a bundled YouTube extractor / resolver update: no, it ships 2026.08.19.
- [ ] Compare official VRChat release notes with the observed failure date.
- [ ] Track the existing [VRChat resolver report](https://feedback.vrchat.com/bug-reports/p/update-bundled-yt-dlp-to-20261206) and [yt-dlp upstream issue](https://github.com/yt-dlp/yt-dlp/issues/18123).
- [ ] Keep external resolver failures separate from BetterYTS Worker failures in incident reporting.

## P1 — Repair and validate the BetterYTS Music clients

### APP-01 — Desktop YouTube IFrame error handling

Source audit on `betteryts-music/main` found that `desktop/ui/app.js` currently registers `onError: () =>`, discarding the IFrame error object. It marks the current track failed and automatically skips after a delay. The player initialization path has no explicit startup timeout.

- [ ] Preserve and report the actual YouTube IFrame error code.
- [ ] Distinguish blocked/unembeddable/identity errors from transient network or player failures.
- [ ] Do not automatically skip or retry indefinitely on a permanent policy or embed error (including error 153); show a useful diagnostic instead.
- [ ] Add a bounded IFrame initialization timeout and clear it on successful readiness.
- [ ] Guard callbacks against stale load generations so an old player event cannot skip or overwrite a newer track.
- [ ] Keep queue, listening-history and room-host/member semantics intact.
- [ ] Add regression tests for each error class, timeout, stale callback and queue behavior.
- [ ] Verify in a real desktop build, not only mocked tests.

### APP-02 — Review and consolidate the existing parity branch

The separate `foulfoxhacks/betteryts-music` repository currently has `main` and an existing `feature/parity-hardening` branch. The feature branch is two commits ahead, zero behind, and changes 15 files. It has no open PR at the time of this update.

- [ ] Preserve the two existing commits; do not discard or overwrite the branch.
- [ ] Review all 15 changed files, especially the large Cargo lockfile changes, native Android player, desktop UI, Tauri main process and link/session code.
- [ ] Reconcile the existing work onto the single `test` branch.
- [ ] Check whether desktop error handling still discards the IFrame error code after the branch changes; do not assume it is fixed.
- [ ] Run Rust tests, dependency checks, desktop type/build checks and Android build/tests.
- [ ] Open one `test` → `main` PR and merge only after exact-head CI passes.
- [ ] Remove the old `feature/parity-hardening` branch only after its work is safely merged and verified.

### APP-03 — Android player and playback-service validation

The existing parity branch already contains some Android improvements: a 15-second player startup timeout in `PlayerHtml.kt`, blocked-vs-failed embed error classification in `PlayerController.kt`, and an end-of-track watchdog. These are candidate changes, not yet verified as a released Android build.

- [ ] Review the existing startup timeout and ensure it is cancelled on readiness and teardown.
- [ ] Verify blocked errors (101, 150, 152, 153) are surfaced distinctly and do not cause uncontrolled retry loops.
- [ ] Test buffering, ready, playing, paused, ended, failed and recovery state transitions.
- [ ] Test screen-off/background, activity pause/resume, process recreation and audio-focus interruptions.
- [ ] Verify notification controls, Android MediaSession, foreground playback service and headset/Bluetooth controls.
- [ ] Ensure a stale callback from a prior track/session cannot affect the current track.
- [ ] Build and test on an Android emulator and a physical device if available.
- [ ] Record Android version, device, app build and sanitized player logs.

### APP-04 — Web and shared playback parity

- [ ] Browser-verify the web IFrame callbacks merged in PR #26.
- [ ] Confirm autoplay rejection is visible and recoverable through a user gesture.
- [ ] Verify play/pause/seek/end/error transitions and queue consistency.
- [ ] Confirm Stream/PearConnect host and member playback behavior after player recovery changes.
- [ ] Ensure a member cannot independently advance the host's queue.
- [ ] Verify desktop, Android and web share the intended error/state contract without forcing identical platform-specific player implementations.

## P1 — Pool reliability and capacity policy

### BE-01 — Measure before changing slot retention

Slot reuse is now least-recently-used (phase 12), and `capacity.lifetimeSeconds` reports how long slots last; use it in the snapshots below.

- [ ] Capture capacity snapshots during idle, ordinary use and representative peak use.
- [ ] Repeat snapshots over multiple windows; preserve timestamps and aggregate counters only.
- [ ] Measure allocation pressure, wraparound, slot reassignment and stale-slot failures under concurrent search.
- [ ] Include video, page, thumbnail-sheet and link-slot consumers in the load model.
- [ ] Add deterministic load tests for concurrent allocation, wraparound, batch reservation, page continuation, linking and stale slot reuse.
- [ ] Decide whether a minimum slot lifetime is needed only after the evidence is collected.

**Do not add a blanket minimum lease yet.** The pool is shared by multiple protocol slot types. A lease or retention policy without an eviction/saturation design could reduce available capacity or break linking and pagination.

### BE-02 — Define a safe saturation policy

- [ ] Define behavior when the pool is under pressure and when all slots are assigned.
- [ ] Preserve atomic batch allocation and prevent within-batch collisions.
- [ ] Define how stale entries are invalidated and how clients recover from expired slots.
- [ ] Add saturation and concurrency tests before changing protocol or Durable Object behavior.
- [ ] Keep protocol v1 and linking semantics backward compatible unless a separately reviewed migration is required.

## P2 — Deployment, branch hygiene and release confidence

### OPS-01 — Validate deployment and rollback procedure

- [ ] Keep production deploys on a clean local `main` matching freshly fetched `origin/main`.
- [ ] Use `npm run deploy`, which runs the new deployment preflight.
- [ ] Do not use direct `cf deploy` as a shortcut; it bypasses the repository's npm preflight.
- [ ] Record the source SHA, CI runs, Cloudflare version ID and post-deploy smoke result.
- [ ] Document and rehearse rollback to the last known-good Worker version.
- [x] Confirm how deployment works: Cloudflare Workers Builds deploys every push to `main`, so merging a PR is deploying. The live smoke checks each deploy.

### OPS-02 — Keep branches tidy

- [ ] Maintain only `main` and `test` in `foulfoxhacks/betteryts`.
- [ ] Recreate `test` from the merged `main` after GitHub auto-deletes it.
- [ ] Keep one active `test` → `main` PR at a time; synchronize before new work.
- [ ] Disable automatic deletion of merged branches in GitHub repository settings if the permanent `test` branch is preferred.
- [ ] Apply the same two-branch policy to `foulfoxhacks/betteryts-music` after the existing parity branch has been reviewed and consolidated.
- [ ] Never force-push `main` or delete unreviewed work.

## User intervention still needed

1. Run the one-line extended diagnostic from the BetterYTS checkout and share `vrchat-diagnostics.json`.
2. Test the same video in VRChat using direct YouTube, BetterYTS stable redirect and a freshly allocated search slot.
3. If possible, repeat on Quest and capture the relevant sanitized VRChat log excerpt.

The code review, test additions, branch consolidation, fixes and documentation can continue from the repository. Actual in-world playback cannot be honestly marked fixed without a VRChat runtime result.

## Completion rule

A green Worker health endpoint, redirect or CI workflow is **not** proof of video playback. Close the incident only after the same controlled test demonstrates the expected video frame and audio in the target VRChat platform/player, with the backend and resolver evidence recorded separately.
