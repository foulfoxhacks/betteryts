# Stream Desktop — Phase 5 checklist

Same rules as [PHASE4.md](PHASE4.md) and [../HANDOFF.md](../HANDOFF.md):
- Short code.
- No new high-risk dependencies: run `tools/osv-check.py` on any lockfile change.
- Tick boxes in the same commit as the work, and push to `main`.

Design: [desktop-blueprint.md](desktop-blueprint.md) §7, §9.

Phase 5 goal: BetterYTS Stream is easy to install and keep current on every platform, and PearConnect Desktop users have moved over.

## Steps

### Updates
- [x] **Update check:** `app/src/update.rs`. At start (console switch "Auto", on by default) and with "Check now", the app asks `api.github.com` for releases. It picks the newest **published** `stream-desktop-v*` release newer than this build and only accepts links to this repository's release pages (drafts, other products and foreign links are skipped; tested). The console shows the version and copies the release page link. Nothing is downloaded or installed. One request with a generic User-Agent and no identifiers. `ureq` was already in the tree.
- [ ] **Automatic updates** (Tauri updater with signed update manifests): _waiting on the owner_. It needs an updater key pair, with the private key kept as a GitHub secret.

### Packages
- [x] **AppImage and .rpm** from the release workflow: the Linux job bundles `deb,rpm,appimage` (Tauri bundler, no new crates; `APPIMAGE_EXTRACT_AND_RUN=1`, so the runner needs no FUSE). They're collected into the same draft release, with `.sha256` files. _First real run is the next tag (0.5.0)._
- [x] **Flatpak:** the template `apps/stream-desktop/flatpak/dev.foulfoxhacks.betteryts.stream.yml.in` (GNOME 48 runtime) repackages the release `.deb`. Permissions: network, Wayland/X11, DRI, the Secret Service keychain and the Discord IPC socket. `tools/flatpak-manifest.py` (self-tested) fills in the version and the `.deb`'s SHA-256. The release workflow test-builds it with `flatpak-builder` from that build's `.deb`, then attaches `dev.foulfoxhacks.betteryts.stream.flatpak.yml` (+ `.sha256`) to the draft. _Publishing to Flathub is up to the owner._
- [ ] **macOS** (.dmg): _waiting on the owner_ (Apple Developer ID for signing and notarization).

### Signing
- [ ] **Windows code signing** (.msi / .exe): _waiting on the owner's certificate_. The workflow step is ready to add once a certificate secret exists.

### PearConnect Desktop retirement
- [x] **Retirement plan:** [pearconnect-retirement.md](pearconnect-retirement.md). It has the feature map, the gaps to close (chat `!skip`, social ticker, portrait overlays, guided first-run check), the steps for moving a user's settings, the timeline and draft notice text.
- [x] **Settings import:** the console's "Moving from PearConnect? → Import" takes a pasted PearConnect `.env` (`app/src/import.rs`). It imports the Pear Desktop address and token (token to the keychain), the TikFinity address (loopback only) and the BetterYTS origin (https only), and reports every other key with the reason it was skipped (tested). PearConnect Desktop's OS-encrypted credentials can't be read, so those users re-enter them.
- [x] **Chat `!skip`:** a moderator or the owner (never viewers) types `!skip`. The request that's playing (or being handed to the player) is marked skipped in BetterYTS Stream with an audit reason, and Pear Desktop moves to the next track. Works from Twitch, YouTube and TikFinity chat (tested).
- [x] **Guided setup check:** the console's "Check setup" (`app/src/setup.rs`) lists the session, player (Pear Desktop), chat sources and automations as ✓ / ✗ with a next step for each. It's built from the states the console already tracks, with no network calls of its own (tested).
- [x] **Social ticker and portrait overlay:** the local overlay takes `?view=ticker` (one scrolling line of the last 8 trigger lines; repeats ignored; tested) or `?layout=portrait` (a narrow vertical card for portrait canvases such as TikTok Studio). The console's overlay row has a variant picker, and its copied URL keeps the token in the `#fragment`.
- [ ] **Retire:** a last PearConnect release that points to BetterYTS Stream. _Waiting on the owner's go._

### Carried from Phase 4 (waiting on the owner)
- Live checks with the real apps: VRChat input / OSCQuery / OSC out, Intiface, OBS, YouTube official API, TikFinity event fields.
- OwO / GiggleTech, then electrical outputs (PiShock, DG-LAB), only after the haptics are proven on real hardware.
- Paid requests: provider choice and legal review.

### Release
- [x] **Release 0.4.0 draft verified** (2026-12-01): the `.msi`, setup `.exe` and `.deb` match their `.sha256` files (`sha256sum -c` now works directly). Still a draft; the owner publishes.
- [x] **Release 0.5.3:** version 0.5.3 (the 0.5.0–0.5.2 builds failed in the new Flatpak test step before any release was made; the workflow now uses GNOME 50, Flathub's `org.flatpak.Builder` with the runtime installed up front, a host-side missing-library check and time limits, and can be test-run by hand without a tag); tag `stream-desktop-v0.5.3` builds the **draft** (.msi, .exe, .deb, .rpm, .AppImage, Flatpak manifest); verify every checksum; publish when the owner says so. _(Draft built 2026-12-01; .msi, .exe, .deb, .rpm, .AppImage and the Flatpak manifest verified against their .sha256 files; not published.)_
