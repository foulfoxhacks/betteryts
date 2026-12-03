# BetterYTS Sync — end-to-end encrypted library sync

Implementations: `web/sync.js` (website) and `core/src/sync.rs` in
[betteryts-music](https://github.com/foulfoxhacks/betteryts-music) (Android, desktop). Both are
tested against the same fixed vectors, and the website's tests decrypt a ciphertext made by the app.
Server: `src/sync/` (one `SyncVault` Durable Object per vault).

## Keys
- **Sync code**: `BTS1-` + 32 random bytes in Crockford base32 (52 characters, groups of four).
  It is the only secret and never leaves the user's devices.
- From the key `k` (lower-case hex), with SHA-256:
  - vault ID = first 32 hex characters of `SHA-256("betteryts-sync:id:" + k)`
  - auth secret = hex `SHA-256("betteryts-sync:auth:" + k)` (the server stores only its SHA-256)
  - encryption key = raw `SHA-256("betteryts-sync:enc:" + k)` → AES-256-GCM, random 12-byte IV,
    associated data = the vault ID.

## API (`/api/sync/{vaultId}`, `Authorization: Bearer <auth secret>`, never cached)
| Method | Body | Result |
|---|---|---|
| GET | | `{ ok, data: { version, updatedAt, iv, data } }` or 404 |
| PUT | `{ iv, data, baseVersion }` | `{ ok, data: { version, updatedAt } }`; 409 `CONFLICT` with the current version if `baseVersion` is stale |
| DELETE | | erases the vault |

The first PUT claims the vault for that auth secret; others get 403. Limits: 3 MB of base64
ciphertext, 120 writes per hour per vault; vaults idle for a year are deleted. Browsers may only
call it from this site (no CORS).

## Payload (inside the ciphertext)
`{ "format": "betteryts-sync", "version": 1, "backup": <betteryts-backup v1>, "ledger": { key: [at, hash|null] } }`

Ledger keys: `f:<videoId>` liked, `c:<channelId>` subscription, `d:<videoId>` disliked,
`p:<playlistId>` playlist (hash = FNV-1a 32 of `name + "\n" + item ids joined by ","`),
`s:<lower-case name>` smart playlist (hash of the rule's fields in a fixed order), `settings`
(hash of `hiddenChannels|hiddenWords|skip categories that are true, sorted`). `hash = null` means
removed; removals are forgotten after 180 days.

## Sync round
1. Compare the current library with the snapshot from the last sync; record changed keys in the
   ledger with the current time (removed keys with `null`).
2. GET the vault (404 = empty), decrypt, merge ledgers: per key the newest entry wins (ties: present
   beats removed, then the larger hash).
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:07ed9a080e888c56f56af08422c22952b20ea0f163203905604d7cca5f70c3fb -->

3. Rebuild favorites, subscriptions, dislikes, playlists, smart playlists and selected settings from the
   winners (values come from whichever side has that hash). Listening history is device-local and is
   deliberately excluded from this library vault on every client. The queue and playback positions
   are local; manual backup files may still include local history and the queue. Cross-device history,
   when implemented, must use a separate domain-derived encrypted vault with explicit per-device opt-in.

<!-- /coderabbit-ai-generated:v1 -->
4. If the ledger differs from the vault's, encrypt and PUT with `baseVersion`; on 409, go to 2.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b8c0b44d2833d6d520e9c09d3b9866bdd87ee7ea4e04d4bf617bccf6229aba93 -->

5. Save the new snapshot and ledger; apply the merged library locally.

## Concurrent playlist edits

When the local and vault versions both differ from the last synced playlist, the existing winner
rule still decides the original playlist. The updated client adds the other version as an ordinary
playlist named “Conflict copy: …”. If a deletion wins, only the edited version survives as a copy.
If a deletion loses, there is no additional playlist to copy. Copies contain only tracks that are
eligible for Sync.

The ID is derived from the playlist key, losing hash and winning hash, so retrying a completed write
with the same winner does not add another copy. This uses the existing v1 backup and ledger; older
clients can read copies but do not create them. Without a shared baseline, Sync uses the original
winner rule. This does not merge individual edits within a playlist.

Sync stops without saving if keeping the copy would exceed 100 playlists or a version of the
conflicting playlist exceeds the web limit of 500 items. Back up both libraries before freeing
space or shortening a playlist, then retry Sync.

<!-- /coderabbit-ai-generated:v1 -->
