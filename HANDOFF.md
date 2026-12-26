# Handoff

## Branch & state
- `v2.51.0` (`dcd244fd`) is **live on Primula** (`192.168.1.50:3737`).
- `fix/after-2.51.0` adds Wave 9 (`2.52.0`):
  - `3605e148` + `940017cc`: eliminated live-measured slow read-worker queries (`Tracks WHERE mbid IN (json_each)` → preloaded rows + integer `album_edition_id`, `SCAN DownloadQueue` payload reads → partial `idx_download_queue_upgrades`, `json_each CROSS JOIN Recordings` → in-memory diffing in `refreshListenerCounts`).
  - `4c9cc110`: cut live-measured `v2.51.0` write-lock stalls (`ensureExtraFileLookupIndexes`, `WHEN`-guarded `TrackFiles` canonical FK triggers, zero sync `fs.*` inside `import:file-record`, single-transaction `import:file-record` / `metadata-backfill:file`, pre-warmed `warmCaseSensitivityCache`, gated backfill/conform `TrackFiles` stat updates, `skipInitialRenew` on `startExecutionHeartbeat`).

## Live Primula state (`192.168.1.50:3737`, running `2.51.0`)
- After 114.4 min uptime: `eventLoopLag` mean ~20.55 ms / p99 ~27.26 ms / max 5.42 s; 28 / 8,212 slow requests (0.34%).
- Downloads **enabled** (`isPaused: false`). Provider priority: **Deezer > Apple Music**.
- Remaining work: ~344 `RefreshArtist` jobs queued (`2,996` completed, `4` failed); `ConvertLossless #56882` at `16,976` files left (ETA 1d 7h).
- Temporary ZFS snapshots `@pre-2.50.0` and `@pre-2.51.0` both destroyed after verification.
- Plex sync/cleanup approved **after** library cleanup round finishes.
- **15 stopped server apps** remain stopped and must be restarted once the live library cleanup round finishes.

## Verification & not yet verified
- Wave 9 verified on WSL Linux by `@verifier` (`#112`) with 0 ESLint errors/warnings and 0 failures.
- `2.52.0` changes are **not yet live-verified on Primula**.

## Next steps
1. Merge `2.52.0` PR after GitHub Actions CI passes, tag `v2.52.0`, and deploy to Primula once Docker image builds (using a temporary ZFS snapshot, destroyed after verification).
2. Let remaining `RefreshArtist` & `ConvertLossless` jobs finish, then execute the approved library cleanup round (`Housekeeping` → wrong-artist & legacy duplicate removal → `prune-preview` → enable unmonitored/stray removal → queue prune & rebuild → `RenameFiles` → `RetagFiles` with `scrub_audio_tags: true`).
3. Connect and verify Plex `Compare`/`Repair` + followed playlist sync, then restart the 15 stopped server apps.
