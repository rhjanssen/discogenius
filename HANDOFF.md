# Handoff

## Branch & state
- `v2.52.0` (`d4ebff46`) is **live on Primula** (`192.168.1.50:3737`).
- `fix/after-2.52.0` adds Wave 10 (`2.53.0`):
  - `038d6704`: embedded artwork resolution & 2 MiB JPEG derivative byte budget enforced across `writeMetadataWithCover` and `applyToStagedFiles` (FLAC/MP3/M4A/OGG/Opus, sidecars untouched, off-by-one rounding fixed).
  - `a000bc63`: monotonic `Housekeeping` progress/cancel/yield boundaries and restart-safe `Videos/{fromId} -> Videos/{toId}` MediaCover folder relocation after recording merges (zero schema changes).

## Live Primula state (`192.168.1.50:3737`, running `2.52.0`)
- Deployed cleanly after stopped consistent ZFS snapshot `@pre-2.52.0` (destroyed immediately after verification).
- Downloads **enabled** (`isPaused: false`). Provider priority: **Deezer > Apple Music**.
- Remaining work: ~342 `RefreshArtist` jobs queued (`2,996` completed, `4` failed, `2` started); `ConvertLossless` queued (`1`); `DownloadAlbum` `4,730` completed.
- Temporary ZFS snapshots `@pre-2.50.0`, `@pre-2.51.0`, and `@pre-2.52.0` all destroyed after verification.
- **15 stopped server apps** remain stopped and must be restarted once the live library cleanup round finishes.

## Verification & not yet verified
- Wave 10 verified on WSL Linux by `@verifier` (`#121`) with 0 ESLint errors/warnings and 0 failures.
- `2.53.0` changes are **not yet live-verified on Primula**.

## Next steps
1. Merge `2.53.0` PR after GitHub Actions CI passes, tag `v2.53.0`, and deploy to Primula once Docker image builds.
2. Continue observing live `RefreshArtist` & `ConvertLossless` completion, then run the approved library cleanup round (`Housekeeping` → wrong-artist & legacy duplicate removal → `prune-preview` → enable unmonitored/stray removal → queue prune & rebuild → `RenameFiles` → `RetagFiles` with `scrub_audio_tags: true`).
3. Connect and verify Plex `Compare`/`Repair` + followed playlist sync, then restart the 15 stopped server apps.
