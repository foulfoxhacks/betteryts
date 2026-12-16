# BetterYTS playback recovery tracker
Incident: BYTS-2026-12-VRC-01 | Opened 2026-12-10 | P0 | Status: phases 1–10 merged; latest live backend smoke passed for Worker, pool readiness/capacity, protocol and redirects; search/thumbnail/pagination and actual VRChat playback still pending
Scope: October 10–December 10; focus November 16–December 10, 2026.

## Current handoff
Restore the BetterYTS-controlled VRChat backend first. The Worker redirects to canonical YouTube watch URLs; it does not control VRChat's bundled resolver. Preserve search v1 (20,000 baked slots), linking v2, thumbnail sheets, pagination, rooms, SEO and auth. Do not alter VRChat executables or bypass provider restrictions. Do not merge/deploy until validation and authorization.

| ID | Work | State |
|---|---|---|
| VRC-01 | Live HTTP and actual player baseline | HTTP VERIFIED on owner machine; runtime untested |
| VRC-02 | Isolate backend vs external resolver | DONE on owner PC (phase 13): the resolver fails direct YouTube URLs and BetterYTS slots alike; in-world comparison pending |
| VRC-03 | Audit media player routing and protocol | REVIEW: source checked |
| VRC-04 | Repair redirect/cache defects | MERGED: PR #21, CI passed |
| VRC-05 | Audit Durable Object pool | Batch reservation and capacity telemetry live; LRU reuse + `lifetimeSeconds` (phase 12) |
| VRC-06 | Upstream error classification | MERGED: 403/429/503 distinguished; hotfix CI passed |
| VRC-07 | Backend implementation | PHASES 1–8 MERGED; CI and production HTTP passed |
| VRC-08 | Regression tests | PASSED: 127/127 owner tests and CI on phase 8 |
| VRC-09 | CI, deployment and rollback | Production build 85aa6d3+ confirmed; Cloudflare version 01410cf1-78d1-4396-afaf-ff47f30ee7f0; rollback not tested |
| VRC-10 | Verify in-world playback on PC and Quest | BLOCKED: runtime access |
| VRC-11 | Track official VRChat resolver update | EXTERNAL: bundled yt-dlp on the owner PC is 2026.08.19, older than the 2026.11.23 fix |
| BE-01 | Separate liveness, redirect health, upstream and actual playback | LIVE VERIFIED: Worker/pool/redirects; external playback untested |
| BE-02 | Distinguish temporary metadata errors from missing videos | MERGED; regression tests pass |
| APP-01 | Web IFrame error and autoplay callbacks | MERGED PR #26; browser verification pending |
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
- [x] npm test, npm run typecheck, npm run build pass on candidate SHA (2773d66, owner Windows checkout; 118 tests passed).
- [ ] Fresh search returns protocol v1, no-store, valid IDs and slots; slots redirect 302 to matching canonical watch URLs; thumbnail/page/link contracts unaffected.
- [x] Test cached upstream result after slot reuse; simulated cache-hit eviction regression passed.
- [x] Verify /api/health, /vrc/info, /vrc/search, /v/{id}, /lucky and /vrc/p/{slot} with diagnostic UnityPlayer user agent and no automatic redirect following (owner report 13:50:59Z).
- [ ] Compare the same authorized test media via direct YouTube URL, BetterYTS stable redirect, fresh pool slot and authorized direct MP4 in VRChat (PC/Quest, AVPro/Unity); record client build, resolver version, error, first frame and audio.
- [ ] Record pre-deploy SHA, CI run, deployment ID, rollback and post-deploy checks.
- [ ] Separate backend restored from actual VRChat playback restored. Do not mark either verified without evidence.

## Current limitations
Live retrieval of BetterYTS endpoints failed from this environment (not proof of outage). No VRChat runtime or deployed Worker logs inspected. Phase 1 and phase 3 CI passed on PR and merge SHA. Phase 2's syntax regression is corrected. Actual playback remains unverified. Existing baked slots can still expire between requests under heavy load; protocol-level lease/capacity decision remains open.

## Phase 2 — 2026-12-10
- PR #21 merged as dbaaac0c014e825839f44dccc7e58f05dd4d5af8. PR CI and provenance succeeded; merge CI run 48547990016 passed typecheck, tests, build, SEO and security checks. No deployment proof.
- Live HTTP retrieval attempted again for /api/health, /vrc/info and /v/{id}; retrieval unavailable, not proof of outage.
- 194315a2: retain upstream HTTP status, stop search fallback on 403/429, distinguish provider errors from missing metadata. 404 only when both metadata endpoints explicitly return 404.
- da66680d / 540a71a3: GET /api/health/vrchat checks Worker and pool read readiness, no-store; 503 on pool failure. YouTube and VRChat playback explicitly not_checked. This is not an end-to-end playback check.
- e0fd6260: tests for pool failure, provider status and throttling without fallback.
- Next: verify phase 2 CI, deployment, live redirect response, and actual VRChat playback. Do not claim restoration until observed. Existing official resolver incompatibility remains external.

## Phase 3 — 2026-12-10: CI regression and live diagnostic
- PR #22 was merged before CI passed (896c8fcc79fc3678ac5630a2b8fa6b391614fb19). PR CI [48548391657](https://github.com/foulfoxhacks/betteryts/actions/runs/48548391657) and main CI [48548474168](https://github.com/foulfoxhacks/betteryts/actions/runs/48548474168) failed; TypeScript typecheck passed, but Node 26.13.1 rejected a constructor parameter property in UpstreamError in strip-only mode. Five test files failed to import, 62 tests passed. Build and downstream checks were skipped.
- [f4c19db2](https://github.com/foulfoxhacks/betteryts/commit/f4c19db2064442336b2d8a1768cf0fc51005e233): replace the parameter property with a declared field and explicit assignment, retaining error classification. Do not weaken tests or CI.
- [a37dabd9](https://github.com/foulfoxhacks/betteryts/commit/a37dabd9042a4ef35f7c54fe1ba1616758c30e75): add scripts/check-vrchat-playback.mjs. Manual invocation, no media fetching, no client modifications, no automatic redirect following. Optional single search uses ordinary slot allocation.
- Live retrieval of /api/health, /api/health/vrchat and /vrc/info still unavailable from chat environment; run the smoke test from a network with access.
- Minimum slot lifetime is deferred until green CI and measured capacity/traffic: the shared pool also holds link/page/sheet slots. A blanket lease could introduce pool exhaustion or linking failures. Need a saturation policy, atomic allocation and dedicated load tests before changing it.
- Do not treat merge as proof of CI or deployment; require green CI on the exact candidate and post-merge SHA.

### Run the HTTP smoke test
From a checkout of this branch using Node 22+ (replace VIDEO_ID with a real authorized test video ID):
```sh
node scripts/check-vrchat-playback.mjs VIDEO_ID
node scripts/check-vrchat-playback.mjs VIDEO_ID --search "test video title"
```
The optional search may allocate normal public slots. The JSON report distinguishes failures and untested checks. It never verifies actual in-world playback.
For runtime testing, compare the same authorized video directly and via /v/VIDEO_ID; use the report's actual pool video ID for a separate direct-vs-slot comparison. Record first frame/audio and resolver logs; redact credentials and signed CDN URLs.

## Phase 4 — 2026-12-10: independent production validation
- PR #23 merged as 3dfcc17332398913f572aa95d27d504a83d91920. [PR CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48548908992) and [main CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48555828146) passed; provenance checks passed too. No deployment verified.
- Repository .github/workflows/ci.yml explicitly states deployments are manual (npm run deploy). Do not infer a release from the merge.
- curl from this session could not resolve yts.foulfoxhacks.dev; web retrieval also unavailable. This does not prove production DNS is down globally.
- Official VRChat [2026.4.2p2](https://docs.vrchat.com/docs/vrchat-202642p2) dated Dec 8, build 1955, does not list a resolver update. [Community report](https://feedback.vrchat.com/bug-reports/p/update-bundled-yt-dlp-to-20261206) reports primary extractor failing and fallback sometimes succeeding. No official resolution established.
- 4fc105bd: independent live smoke workflow, triggered by changes to diagnostic/workflow or manually, read-only token, no media download or deployment. JSON artifact is evidence from the GitHub runner; optional query only on manual invocation.
- ef07a2f0: encode search cursor in a new cache-key namespace to avoid URL reserved character ambiguity.
- faf398f9: regression test with actual simulated cache hit, full ring eviction, and reassignment without additional upstream fetch.
- Readiness endpoint added to OpenAPI.
- Pool lease remains deferred until traffic/capacity and linking saturation policy are measured; no schema change.
- Production verification gates: review live smoke artifact, compare reported build to deployment record, manually deploy only with authorization if needed, rerun smoke with optional query, compare direct vs redirected playback in actual VRChat. No claim of successful playback based on HTTP results.

## Phase 5 — 2026-12-10: production HTTP verified
- PR #24 merged as 2773d66ac0e6335bc5d77728b72ed9864cee86ee. [PR CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48556353675) and [main CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48556676988) passed; provenance passed. [Independent live smoke](https://github.com/foulfoxhacks/betteryts/actions/runs/48556354023) passed on earlier production build 3dfcc17, without optional search.
- Owner Windows checkout at 2773d66: Node 26.13.1, npm 12.2.1, version-specific workerd install-script approval, typecheck passed, 118/118 tests passed, production build passed. Local install audit reported zero vulnerabilities. CLI deployment returned fetch failed; exact deployment receipt and rollback ID not obtained. Production health nevertheless independently reported build 2773d66.
- Owner production diagnostic at 2026-12-10T13:50:59.477Z: backendHttpPassed=true; vrchatPlayback=not_checked. Worker 200 (170ms), pool readiness 200 (90ms), protocol v1 / 20000 slots (77ms), stable redirect 302 (45ms), lucky redirect 302 (48ms), fresh search 200 and matching slot 684 redirect 302 (316ms). Video ID dQw4w9WgXcQ. Slot is mutable; resolve immediately before any runtime test, do not rely on it indefinitely.
- Owner independently confirmed /api/health version 1.1.1 build 2773d66, /api/health/vrchat worker/pool ok, and /vrc/info protocol v1 and sheet dimensions 1280x540.
- Separate local tooling issue: extensionless zero-byte System32 node file shadowed Node command. Explicit node.exe path and session alias worked. Cloudflare API IPv4/IPv6 and Node fetch now return HTTP 404 at API root (transport works); CLI OAuth account verification still unavailable. No credentials or personal paths recorded.
- Backend HTTP recovery verified for this test case, not proof of actual playback or every search/thumbnail/page/link path in production. Next: same-world direct YouTube vs stable BetterYTS vs fresh pool slot playback and authorized direct MP4 control; capture sanitized runtime logs. No further deploy required for current playback tests.

## Phase 7 — provider deadlines and capacity evidence
- PR #26 merged as 58467f1367677f06a5625d63285d73503247386c; [synchronized PR CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48562702437) and [main CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48563774153) passed. No post-merge deployment/runtime verification.
- Repository policy: only main and test, one active test -> main PR, synchronize before new work and after merge, no force-push to main, no deployment without authorization.
- 5fcde632: eight-second deadline per YouTube InnerTube, HTML and oEmbed request including response body; abort timed-out requests and map to 504. Do not retry HTML after a timeout; normal first-page fallback remains bounded by two sequential deadlines. Best-effort metadata still succeeds when one provider responds.
- df42c2d / 7eca3af / 2bd1ec6: GET /api/health/vrchat/pool returns no-store aggregate size, used, free, recent60s and recent600s. Recency counts distinct currently assigned slots by last assignment/refresh; not request rates, unique users, evictions, or guaranteed remaining lifetime. No keys, video IDs, individual timestamps or link codes exposed.
- New tests cover deadline abort, success/error preservation, no fallback on timeout, timeout metadata classification and pool counters under a fake clock. Phase 7 PR CI failed at typecheck; see phase 8.
- Existing allocator, slot count, protocol versions and linking semantics unchanged. Measure pressure across representative traffic periods before choosing a minimum retention interval or saturation policy. A full pool is expected under ring operation, not automatically an outage.
- Production remains last verified at 2773d66. No phase 6/7 deployment claimed. Actual in-world playback, browser room/playlist behavior, and Cloudflare CLI authentication remain open.

## Phase 8 — CI correction
- PR #27 merged as a19343eb3d8787d5bf6f3825a8b26e696d98427f despite failed [PR CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48565258049) and failed [main CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48570248551). Provenance passed but unit tests and production build were skipped.
- Exact failure: src/lib/innertube.ts(39,16), TS2345: number | undefined not assignable to number | null. Narrow the timer before clearTimeout; preserve abort/deadline behavior, tests and production configuration.
- Fast-forwarded test to main before correction. No third branch. Require green exact-head CI before merge and confirm main CI afterward; keep test synchronized. Do not deploy until authorized.
- Last verified production build remains 2773d66. Phase 6/7 runtime, pool pressure measurements and actual in-world playback remain unverified.

## Phase 9 — production evidence and stale-deploy prevention
- PR #28 merged as 85aa6d3c7cb3ed9a7d704186d783b4f35038d390; [PR CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48570475925) and [main CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48570946942) passed; both branches synchronized before phase 9.
- Owner accidentally deployed older checkout 2773d66, removing the newly introduced capacity route. Owner then stashed exact workerd approval, fast-forwarded main to 85aa6d3, reapplied approval, installed dependencies, passed typecheck and all 127 tests, and deployed successfully. No dependency vulnerabilities reported by npm ci. Second stash apply was redundant, not a failed first restore.
- Cloudflare deployment receipt: current version 01410cf1-78d1-4396-afaf-ff47f30ee7f0; build 85aa6d3+ (local workerd approval). Previous deployment receipt 176ecabc-2582-4d67-9325-672cc06c7417 corresponds to older code, not the current baseline. No rollback attempted.
- Owner production snapshot: capacity size=20000, used=20000, free=0, recent60s=0, recent600s=0 before search. Three successive observations in the same short period; not representative of peak traffic. A full ring remains reusable. Need peak snapshots before setting retention.
- 2026-12-10T15:32:32.729Z owner smoke: all six checks passed; Worker 200/202ms, pool 200/62ms, protocol 200/67ms, stable redirect 302/63ms, lucky redirect 302/52ms, search 200 and matching slot 684 redirect 302/799ms. Actual VRChat playback remains not_checked.
- Deployment guard candidate: npm run deploy requires clean main matching freshly fetched remote main; fails closed if git or remote check fails. Direct cf deploy and old checkouts do not inherit this guard; it is not a replacement for branch protection or deployment authorization.
- Pin exact workerd@1.20261113.1 install-script approval matching package-lock; no dependency version change. Ignore only root vrchat-diagnostics.json, retaining file locally. Candidate tests verify stale/dirty/test branch and fetch failure rejection. No deployment of phase 9.
- For intentional updates to tracked production configuration or manifests: commit through test -> main before deploying. Existing ignored release APKs are unaffected. Review ignored assets separately before release.

## Phase 10 — extended HTTP verification
- PR #29 merged as fd0c40b62fbdfcab09901ba604d4b637f4263177; [PR CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48582056596), [main CI](https://github.com/foulfoxhacks/betteryts/actions/runs/48582611894) passed. GitHub auto-deleted test; recreated from main, verified zero ahead/behind.
- Extended diagnostic checks capacity invariants, optional exact expected build, search slot, thumbnail JPEG response/no-store, and next-page protocol/no-store where a continuation exists. Thumbnail marker checks are basic validation, not image decoding or proof of correct content. No media download, VRChat executable modifications or linking activity.
- Optional --search now includes a thumbnail and, when available, one continuation request; routine PR smoke remains without search to avoid needless provider/Images usage. Use --expect-build 85aa6d3+ to check the last verified deployed version, or supply a newly verified exact build.
- PR #30 merged as b75123004eee7f30f00025042070345a74958e74. PR CI, provenance and live smoke passed; main CI, provenance and IndexNow passed. Main CI: 48584504153; provenance: 48584504262; IndexNow: 48584504095.
- Live smoke artifact [48584091213](https://github.com/foulfoxhacks/betteryts/actions/runs/48584091213) checked production build fd0c40b / v1.1.1. Worker 200, pool readiness 200, pool capacity 200, protocol v1, stable redirect 302, lucky redirect 302. Capacity size=20000, used=20000, free=0, recent60s=0, recent600s=9. Fresh search, thumbnail and next-page were not checked because the PR smoke used the no-search default. Actual VRChat playback remains not_checked.
- The optional extended diagnostic must still be run with --search and --expect-build fd0c40b. This will check fresh search/slot, thumbnail JPEG/no-store and next-page where continuation is present. JPEG boundary validation is not full image decoding.
- New detailed remaining-work checklist: [PLAYBACK-REMAINING-TASKS.md](PLAYBACK-REMAINING-TASKS.md). It separates confirmed work from user/runtime tasks and client work.
- BetterYTS Music still has an unmerged feature/parity-hardening branch, 2 commits ahead / 0 behind and 15 changed files; no PR open. Review and consolidate safely onto test before deleting it. Desktop IFrame onError currently discards the error object, and no explicit startup timeout was found in desktop app.js. Android branch already contains a 15-second startup timeout, blocked-error classification and end watchdog; these need build/runtime validation rather than being treated as absent.


## Phase 11 — verified smoke and remaining-task handoff
- Production build fd0c40b was observed by live smoke on 2026-12-10T15:44:28.768Z. Backend HTTP passed; external VRChat playback not checked.
- PR #30 and main CI/provenance/IndexNow succeeded. PR #30 merge SHA b75123004eee7f30f00025042070345a74958e74.
- Current open tasks and acceptance evidence are maintained in [PLAYBACK-REMAINING-TASKS.md](PLAYBACK-REMAINING-TASKS.md). Keep this tracker as the incident evidence log; update the remaining-task checklist as tasks close.
- Branch policy: only main and test. GitHub auto-deleted test on merge; it must be recreated from main after each merge unless repository auto-delete setting is disabled.

## Phase 12 — backend re-verified; slot reuse fixed

- 2026-12-12T04:02Z: `node scripts/check-vrchat-playback.mjs dQw4w9WgXcQ --search "lofi hip hop" --expect-build dcd4b7e` against production: all 9 checks passed (worker build dcd4b7e / v1.1.1, pool readiness, capacity size=20000 used=20000 free=0 recent60s=0 recent600s=14, protocol v1, stable and lucky redirects, fresh search slot 2005 → 302, thumbnail sheet JPEG, next page). Every slot of a second search (`daft punk`, 12 results) redirected to its own video ID, and the sheet/next-page slots answered for UnityPlayer and NSPlayer user agents; GET and HEAD behave the same.
- Defect found by code review: once full, the pool reused slots strictly in ring order. A popular video keeps its old slot, and searches refresh it; when the ring pointer reached that position the slot went to another video even if a search had just returned it, so a world could play the wrong video. Fixed: empty slots still fill in order, then the least recently used slot (`at`, indexed) is reused, skipping slots the batch holds; a player loading a slot (`/vrc/p/{slot}`) marks it used (at most one write per slot per minute). A slot now stays valid until 20,000 other entries are handed out after its last use.
- New aggregate `capacity.lifetimeSeconds` on `/api/health/vrchat/pool` (null while free slots remain): the age of the least recently used slot, i.e. how long slots currently last. The live diagnostic validates and records it when present.
- External resolver: yt-dlp fixed the YouTube player change (n-challenge, issue 18123) in 2026.11.23 and 2026.12.06. Whether VRChat's bundled resolver has the fix is still unconfirmed (VRC-02/VRC-03 need an in-world test).
- **Deploy regression and hotfix (2026-12-12):** PR #32 (build 4176982) made the Worker call a new pool method, `use()`, but the pool Durable Object kept running the previous code for several minutes after the deployment reached 100%. Every `/vrc/p/{slot}` answered 502 ("The RPC receiver does not implement the method use") until PR #33 (build 89c89c1, deployed 04:15:16Z) went back to `lookup()`, which every version has, plus a best-effort `touch()` in `waitUntil`. Stable `/v/{id}` redirects and search JSON were unaffected. Outage: in-world slot loads, from the 4176982 deploy until 04:15:23Z (about 10 minutes). Lesson, now covered by a regression test: a Worker must never put a new Durable Object method on the response path in the same deploy that adds it.
- 04:16Z: the pool picked up the new code (`lifetimeSeconds` appeared). Live diagnostic on 89c89c1: 9/9 passed; `lifetimeSeconds=1540964` (the least recently used slot was last used about 18 days ago, so slots currently last weeks).

## Phase 13 — cause isolated on the owner's PC; server and packages hardened (2026-12-16)

**Proven**
- VRChat's own resolver is out of date. On the owner's PC (VRChat 2026.4.2p3, build 1956) `Tools/yt-dlp.exe` is signed by VRChat Inc. and reports 2026.08.19, older than yt-dlp's fixes of 2026.11.23 and 2026.12.06. Run by hand outside VRChat, it failed 8 of 8 fresh search results with "Requested format is not available", and failed the same way for the direct YouTube URL and the BetterYTS slot of each. A second search: 4 of 5 failed, again with no redirect-only failure. A few videos (`dQw4w9WgXcQ`, which our diagnostics use) still resolve, so HTTP checks can't see this.
- The BetterYTS path works in the real client when the resolver does. The only BetterYTS load in the PC's resolver log (2026-12-13T04:33:57Z, slot 3583, after the PR #33 hotfix) resolved to the right video through the third-party VRCVideoCacher. It took 30 seconds to resolve, and the first video data came 12 seconds later.
- PR #32's outage (2026-12-12, about 10 minutes) broke slot loads. It ended before that load.
- Commit 51fa685 (redirects for unknown paths) isn't involved: yt-dlp, Unity and AVPro user agents still get the YouTube redirect on `/search`, plain paths and slots.

**Likely, not proven**
- ProTV gives up first. Its default loading limit is 20 seconds without a retry (Midnight Cabin: 30), and the load above needed about 42. The VRChat log for that session is gone, so the resulting error wasn't seen.

**Ruled out for this incident**
- The December 15 PlayerErrors are from another service, which answered HTTP 503. "Failed to configure URL resolver" appears at every launch, including sessions where videos resolved.

**Fixed here**
- A deploy resets the pool Durable Object and breaks calls in flight. Slot loads, searches and linking now repeat a failed pool call once (`src/vrc/pool-client.ts`), never when the object is overloaded. Regression test in `test/routes.test.ts`.
- The DO RPC guard from PR #35 failed on Windows (path handling); it now runs there too.
- New `npm run check:resolver`: runs the PC's yt-dlp on fresh results by direct URL and by slot, and says which side is at fault.
- Six OSV advisories cleared by upgrading: serde_json 1.0.157, cross-spawn 7.1.2, minimatch 11.0.13, semver 7.8.6. Nothing added to `ACCEPTED`.

**Prepared in the VRChat packages** (`foulfoxhacks/betteryts-vrchat`, branch `test`, unreleased). 17 regression tests pass and the code type-checks against the SDK and ProTV; the UdonSharp compile in Unity is still to do. Worlds already uploaded need a new upload to get it.
- Panels show loading, playing, or why a video failed, instead of always "Playing".
- The VRC player adapter keeps to one video URL per 5 seconds and retries failed and rate-limited loads.
- Older answers can't replace newer searches, a failed Next/Back keeps its place, short server errors are retried, and the buttons recover if VRChat never answers.
- The editor window finds ProTV TVs with a short loading limit and sets 60 seconds and one retry.

**Deployment:** Cloudflare Workers Builds deploys every push to `main` (check run "Workers Builds: betteryts"). Earlier notes here that say deployment is manual are out of date.

**Still unverified:** the UdonSharp compile of the package changes, and first frame and sound in VRChat, on PC and Quest.
