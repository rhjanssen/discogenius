# Session Handoff

- **Branch**: `agent/issue-227`, rebased onto `main` (`57d458d4`, release 2.30.0). Issue #227, plan `docs/plans/2.30.md` PRs 5 and 6 (part of 4).
- **Done**:
  - Setting `quality.lossless_storage` (`"off" | "flac"`, default `flac`) replaces `convert_alac_to_flac`. A stored 2.29 value is migrated on read (`false` → `off`); the old key is dropped on the next write. UI: Settings → Audio quality → **Advanced** accordion (Fluent `Switch` + `Dropdown`), plus *Recompress FLAC to level 8* and *File pass workers* (`SpinButton`, 0 = automatic).
  - Covers ALAC, WAV, AIFF, WavPack, APE (16/24-bit, mono/stereo) at download import, manual import (converted right after `CanonicalManualImportService`, failure leaves the import as is) and the daily library pass `ConvertLossless` (renamed from `ConvertAlacToFlac`, scheduled key `convert-lossless`). Lossy, E-AC-3/TrueHD, >2 channels, float/32-bit PCM are never touched.
  - Tags carried: after the MD5-verified `flac -8 --verify` encode, TagLib copies every tag, embedded lyrics and all pictures from the source (music-metadata for WavPack: lyrics + pictures), then MD5 is checked again. The write-tags-policy restriction is gone.
  - FLAC recompress (`recompress_flac_level8`, default off): trial encode in scratch, replace only when saving > `flac_recompress_min_saving_percent` (0.5) or > `flac_recompress_min_saving_kb` (1024). Checked files get `TrackFiles.flac_level8_checked = 1` (cleared when the bytes change).
  - CPU pool (`file-pass-pool.ts`): `file_pass_workers` (0 = `max(1, floor(threads/2))`, capped at 4 when any library root is rotational or unknown). Children run under `ionice -c2 -n7 nice -n 10`. Scratch in `file_pass_temp_dir` (default `<config>/tmp/file-passes`), wiped at pass start; per-job dirs removed on success or failure. Only copy-in/copy-out take the folder lock + HDD permit.
  - ReplayGain backfill runs albums in the pool; the fixed 2 s pause is gone. Both passes wait only while `hasPendingImportHandoff()`.
  - `ConvertLossless` and `BackfillReplayGain` are `requiresDiskAccess: false` (they lock per file), so they no longer hold the folder disk class and block global commands for days (#228).
  - `CheckFlacCompression` now re-encodes a 200-file sample (grouped by vendor/block size) at level 8 in scratch and reports measured saving and projected library saving. The block-size/vendor heuristic is deleted.
  - Progress text: files/hour (albums/hour for ReplayGain), remaining, ETA.
- **Half-done**: none.
- **Live-verified**: not live-verified (cloud runner, no LAN). Throughput on Primula (files/hour for convert, recompress, ReplayGain) is **not measured**.
- **Open questions for PO**:
  - Measure throughput on Primula after deploy: the System page description shows files/hour and ETA. Try `file_pass_workers` 4 vs 8.
  - `lossless_storage` keeps the old default (on). On Primula the 2.29 opt-out (`convert_alac_to_flac = false`) migrates to `off`; switch it on after deploy as planned.
  - Run *Check FLAC Compression* once and paste the summary before enabling recompress.
  - CI tool step still needs `workflows` permission: add `flac rsgain` to the `apt-get install` lines in `pull-request.yml` / `release-dockerhub.yml`, otherwise the flac/rsgain tests skip on CI.
