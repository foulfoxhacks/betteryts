# Playback hardening — phase 6
Incident BYTS-2026-12-VRC-01 | Candidate branch; deployment not authorized.

Production HTTP diagnostics on 2773d66 passed 6/6, local tests 118/118. See PR #25 for production evidence and the living tracker. The supplied older VRChat runtime log (Dec 9–10) shows both successful 640x360 playback and failures on direct YouTube URLs: resolver exit code 1 followed by AVPro PlayerError, and rapid reloads followed by RateLimited. This is evidence of intermittent downstream failure, not proof of a particular YouTube challenge or current BetterYTS runtime status. No signed URLs, IPs or credentials retained.

Changes:
- Mutable thumbnail slot URLs now return no-store; internal content-keyed thumbnail cache stays enabled. Invalid sheet IDs rejected; malformed pagination payload returns protocol v1 error.
- Test cache-hit response headers, image body, invalid sheet and malformed page.
- Web IFrame API load and readiness each have a 15-second timeout. Retry is explicit, not automatic; permanent errors 2/100/101/150/153 are explained. Error 5 and unknown errors permit manual retry. Autoplay blocked gets a user-facing prompt.
- Player generations invalidate stale event callbacks and pending startup on close/replacement, independent of playlist metadata sequence. Existing room state and queue not mutated by failure.
- Tests cover loader timeout, concurrent callers, script failure, retry and stale callbacks, and error taxonomy. Browser/room runtime testing remains required.
- Official event contract: https://developers.google.com/youtube/iframe_api_reference

Not included: changes to VRChat's resolver, bypassing provider restrictions, a blanket slot lease (needs measured shared capacity), desktop/Android client changes, Stream/PearConnect confirmation, or CLI dependency updates. No production deployment.

Acceptance: exact candidate CI green; validate web startup timeout/close/rapid track switch, autoplay blocked, playlist transition and room playback in a browser; confirm thumbnail retrieval and no-store in production after authorized deploy; repeat fresh direct vs BetterYTS in-world tests. Preserve existing protocol and all account linking.
