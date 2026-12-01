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
- [ ] **Flatpak:** a manifest in the repo; publishing it to Flathub is up to the owner.
- [ ] **macOS** (.dmg): _waiting on the owner_ (Apple Developer ID for signing and notarization).

### Signing
- [ ] **Windows code signing** (.msi / .exe): _waiting on the owner's certificate_. The workflow step is ready to add once a certificate secret exists.

### PearConnect Desktop retirement
- [ ] **Retirement plan:** `docs/stream/pearconnect-retirement.md`. It covers which PearConnect features map to which BetterYTS Stream features, what's still missing, how a user moves their settings (Twitch / TikFinity / Streamer.bot, Pear Desktop token, session), the timeline, and the notice text. PearConnect stays installable and is never redeployed to pearconnect.mellozone.site.
- [ ] **Settings import:** read a PearConnect `.env` / config the user picks and fill the matching BetterYTS Stream settings. Secrets go straight to the keychain, never to files.
- [ ] **Retire:** a last PearConnect release that points to BetterYTS Stream. _Waiting on the owner's go._

### Carried from Phase 4 (waiting on the owner)
- Live checks with the real apps: VRChat input / OSCQuery / OSC out, Intiface, OBS, YouTube official API, TikFinity event fields.
- OwO / GiggleTech, then electrical outputs (PiShock, DG-LAB), only after the haptics are proven on real hardware.
- Paid requests: provider choice and legal review.

### Release
- [ ] **Release 0.5.0:** tag `stream-desktop-v0.5.0`, verify the draft's checksums, and publish when the owner says so.
