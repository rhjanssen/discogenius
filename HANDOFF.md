# Handoff

## Branch & state
- `v2.50.0` (`107df055`) is **live on Primula** (`192.168.1.50:3737`).
- `fix/after-2.50.0` adds Waves 6–8 (`2.51.0`):
  - `2ab06225`: crash-safe atomic tag, artwork, and sidecar writes (`writeFileSynced` / `writeFileAtomic`, `carryMediaTags` via `rewriteMediaCopy`, duplicate `writeFileInPlace`/`durableWrite` removed).
  - `06df129f`: batched Plex video-artist refresh (`ADR-6`), spatial/inline 255-byte filename capping, `files.damaged` Status link, duplicate `parseJsonObject` cleanup.
  - `0b19ec94`: configurable backup retention (`retention_count=3`, `retention_days=30`), stale `.partial` cleanup, async `GET /api/v1/system/status/storage` breakdown, Fluent UI v9 `StorageSection` & `BackupRetentionSettings`.
  - `4750fa79`: chunked `listener-counts` / `servarr:artist-albums` / `credited-release-groups` write locks, persisted deferred-edition refresh notice on `AlbumPage`.
  - `ae979458`: remaining canonical-vs-provider fallback leaks closed outside tag builders, async bounded `MoveArtist` with chunk rollback.
  - `6bd46ae2`: Check Upgrades vs Scan Folders copy clarity and Tasks/Backups Fluent UI v9 responsive hygiene.

## Live Primula state (`192.168.1.50:3737`, running `2.50.0`)
- Health verified after rollout: `eventLoopLag` mean ~20.5 ms / p99 ~34.5 ms / max 551 ms; 2,027 requests with 7 slow; `sqliteWriteLock.byLabel` capped at 25 entries (`maxWaitMs` ~6.5 s vs 1,502 s on `2.49.0`).
- Temporary ZFS snapshot `HDDs/Applications/discogenius/config@pre-2.50.0` created before rollout and destroyed immediately after verifying `2.50.0`.
- Downloads are **enabled** (`isPaused: false`). Provider priority: **Deezer > Apple Music**.
- Remaining work: ~355 `RefreshArtist` jobs queued (`2,984` completed, `4` failed); `ConvertLossless` actively running.
- Plex sync/cleanup: approved **after** library cleanup round finishes.
- **15 stopped server apps** remain stopped and must be restarted once the live library cleanup round finishes.

## Verification & not yet verified
- Waves 6–8 verified on WSL Linux by `@verifier` (`#89`, `#94`, `#99`) with 0 ESLint errors/warnings and 0 failures.
- `2.51.0` changes are **not yet live-verified on Primula**.

## Next steps
1. Merge `2.51.0` PR after GitHub Actions CI passes, tag `v2.51.0`, and deploy to Primula once Docker image builds (using a temporary ZFS snapshot, destroyed after verification).
2. Let remaining `RefreshArtist` & `ConvertLossless` jobs finish on Primula, then run the approved library cleanup round (`Housekeeping` → wrong-artist & legacy duplicate removal → `prune-preview` → enable unmonitored/stray removal → queue prune & rebuild → `RenameFiles` → `RetagFiles` with `scrub_audio_tags: true`).
3. Connect and verify Plex `Compare`/`Repair` + followed playlist sync, then restart the 15 stopped server apps.
