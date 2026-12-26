# Handoff

## Branch & state
- `v2.52.0` (`d4ebff46`) is **live on Primula** (`192.168.1.50:3737`).
- `v2.53.0` (`919ddd54`) Docker image is built and ready on Docker Hub (Wave 10: embedded artwork resolution/2 MiB budget, cancellable Housekeeping, safe `Videos/{fromId}` MediaCover relocation).
- `fix/after-2.53.0` adds Wave 11 (`2.54.0`):
  - `3999168f`: optional **Refresh monitored artists now** prompt after catalog mode switch + **Retry refresh** / **Re-evaluate plan** / **Review editions** actions on deferred-refresh notices in `AlbumPage`.
  - `cde5bf54`: eliminated cold HDD heap reads in `GET /api/v1/stats` (`monitored_albums AS MATERIALIZED` + partial `idx_track_files_artist_audio`), artist `/page` `wanted_groups` / `ranked_library_state`, and `ArtistTopTracks`.

## Live Primula state (`192.168.1.50:3737`, running `2.52.0`)
- After 23.5 min uptime: `eventLoopLag` p99 **25.59 ms** / max **1.79 s**; `writeLock maxWaitMs` **17.6 s** (down ~9× from 156.5 s on `2.51.0`).
- **All server apps are running again** (per Robert, 2026-12-26 22:18 CET) — keep this in mind when comparing live HDD timings/latency against earlier runs when the 15 apps were stopped.
- Downloads **enabled** (`isPaused: false`). Provider priority: **Deezer > Apple Music**.
- Remaining work: ~339 `RefreshArtist` jobs queued (`3,001` completed, `4` failed); `ConvertLossless` queued (`1`); `DownloadAlbum` `4,738` completed.
- Temporary ZFS snapshots `@pre-2.50.0`, `@pre-2.51.0`, and `@pre-2.52.0` all destroyed after verification.

## Verification & not yet verified
- Wave 11 verified on WSL Linux by `@verifier` (`#129`) with 0 ESLint errors/warnings and 0 failures.
- `2.53.0` and `2.54.0` changes are **not yet live-verified on Primula**.

## Next steps
1. Merge `2.54.0` PR after GitHub Actions CI passes, tag `v2.54.0`, and deploy `v2.53.0` (or `v2.54.0` once built) to Primula with a temporary ZFS snapshot.
2. Continue observing live `RefreshArtist` & `ConvertLossless` completion, then run the approved library cleanup round (`Housekeeping` → wrong-artist & legacy duplicate removal → `prune-preview` → enable unmonitored/stray removal → queue prune & rebuild → `RenameFiles` → `RetagFiles` with `scrub_audio_tags: true`).
3. Connect and verify Plex `Compare`/`Repair` + followed playlist sync.
