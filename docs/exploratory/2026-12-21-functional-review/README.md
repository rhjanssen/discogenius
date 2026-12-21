# Exploratory Backend & Functional Code Review — Issue #290 (2026-12-21)

Findings only; no product code was changed. Audited against commit `5a348512` (`main`).
All **14** `.ref_*` reference clones were present in the workspace and inspected.

## Summary
- **Total findings:** 51 (**21 P1**, **22 P2**, **8 P3**) across 7 backend subsystems.
- **Batched follow-up issues:**
  - **P1 batch (21 findings):** [#293](https://github.com/rhjanssen/discogenius/issues/293)
  - **P2/P3 batch (30 findings):** [#294](https://github.com/rhjanssen/discogenius/issues/294)
- **No live provider calls or host SQLite access were performed.** All findings come from static source inspection of Discogenius (`api/src/`) compared against all 14 `.ref_*` reference clones.

| Area | P1 | P2 | P3 | Total |
|---|---:|---:|---:|---:|
| 1. Downloading | 3 | 2 | 1 | 6 |
| 2. Storing & Moving Files | 2 | 4 | 1 | 7 |
| 3. Converting & Transcoding | 3 | 3 | 1 | 7 |
| 4. Tagging & Labeling | 3 | 4 | 2 | 9 |
| 5. Fetching Metadata & Artwork | 3 | 3 | 1 | 7 |
| 6. Import & Matching | 4 | 3 | 1 | 8 |
| 7. DB Writes & Concurrency | 3 | 3 | 1 | 7 |
| **Total** | **21** | **22** | **8** | **51** |

---

## Reference Clone Coverage Table (Area × Reference Clones Checked)

All 14 `.ref_*` clones were present on disk (`ls -1d .ref_*`). Legend: **Checked** = relevant subsystem files read and compared; **N/A (checked)** = clone inspected and confirmed to have no applicable backend logic for that area.

| Area | `.ref_lidarr` | `.ref_aurral` | `.ref_picard` | `.ref_jellyfin` | `.ref_kodi` | `.ref_tidarr` | `.ref_tiddl` | `.ref_apple-music-downloader` | `.ref_yt-dlp` | `.ref_qbittorrent` | `.ref_immich` | `.ref_arr_scripts` | `.ref_musicbrainz-docker` | `.ref_fluentui` |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **1. Downloading** | Checked (`CompletedDownloadService.cs`, `ProcessProvider.cs`) | Checked (`backgroundProcessSupervisor.ts`, `downloadCancellation.ts`, `jobs/queue.ts`) | N/A (tagger only) | N/A (media server) | N/A (media player) | Checked (`services/tiddl.ts`, `processing/utils/jobs.ts`, `processing-manager.ts`) | Checked (`core/utils/ffmpeg.py` subprocess model) | Checked (`internal/app/artwork.go`, `convert.go` subprocesses) | Checked (`utils/_utils.py` `Popen`, `communicate_or_kill`, `RetryManager`) | Checked (`sessionimpl.cpp` `removeTorrent`, `.!qB` temp) | N/A (photo backup) | Checked (`QueueCleaner`, `TidalVideoDownloader.bash`) | N/A (MB mirror) | N/A (UI-only) |
| **2. Storing & Moving Files** | Checked (`DiskTransferService.cs`, `MoveArtistService.cs`, `FileNameBuilder.cs`) | Checked (`downloadUtils.ts`, `downloadPaths.ts`, `importDiskFile.ts`) | Checked (`util/filenaming.py`, `file.py`) | N/A (read-only library) | N/A (read-only library) | Checked (`tidarr-post-processor.ts`, `jobs.ts`) | N/A (delegates to OS) | N/A (single-root output) | Checked (`utils/_utils.py` `sanitize_filename`, `sanitize_path`) | Checked (`base/utils/fs.cpp` reserved names & empty-dir cleanup) | Checked (`cores/storage.core.ts`, `storage.repository.ts`) | Checked (`Audio.service.bash`, `UnmappedFilesCleaner.bash`) | N/A (MB mirror) | N/A (UI-only) |
| **3. Converting & Transcoding** | N/A (no transcoding) | N/A (no transcoding) | N/A (no transcoding) | Checked (`ProbeResultNormalizer.cs`, `EncoderValidator.cs`, `SubtitleEncoder.cs`, `MediaStream.cs`) | Checked (`DVDDemux.cpp`, `MediaPipelineWebOS.cpp`) | Checked (`download-handler.ts`, delegates to `tiddl`) | Checked (`core/utils/ffmpeg.py` `extract_flac`, `convert_to_mp4`) | Checked (`internal/app/convert.go`, `alacfix.go`) | Checked (`postprocessor/ffmpeg.py` `real_run_ffmpeg`, `_ffmpeg_filename_argument`) | N/A (BitTorrent client) | Checked (`media.repository.ts`, `transcoding.service.ts`) | Checked (`Audio.service.bash`, `TidalVideoDownloader.bash`) | N/A (MB mirror) | N/A (UI-only) |
| **4. Tagging & Labeling** | Checked (`AudioTag.cs`, `XbmcMetadata.cs`, `ExtraService.cs`) | N/A (checked: discovery only, no file tagging) | Checked (`formats/id3.py`, `mp4.py`, `vorbis.py`, `compatid3.py`) | Checked (`BaseNfoParser.cs`, `BaseNfoSaver.cs`, `AudioFileProber.cs`) | Checked (`Artist.cpp`, `Album.cpp`, `TagLoaderTagLib.cpp`) | N/A (delegates to `tiddl`) | Checked (`core/metadata/track.py`, `video.py`) | Checked (`internal/app/media.go`, `mv.go`, `rip.go`) | N/A (delegates to ffmpeg/mutagen) | N/A (BitTorrent client) | N/A (EXIF/XMP photos) | Checked (`LyricExtractor.bash`, `BeetsTagger.bash`) | N/A (MB mirror) | N/A (UI-only) |
| **5. Metadata & Artwork** | Checked (`MediaCoverService.cs`, `MediaCoverProxy.cs`) | Checked (`imageProxyService.ts`, `releaseGroupCoverService.ts`, `musicbrainzHttp.ts`) | Checked (`webservice/ratecontrol.py`, `coverart/providers/caa.py`) | Checked (`ProviderManager.cs`, `RemoteImageController.cs`, `MusicBrainzAlbumProvider.cs`) | Checked (`TextureCache.cpp`) | N/A (TIDAL API only) | N/A (TIDAL API only) | N/A (Apple API only) | N/A (extractor only) | N/A (BitTorrent client) | Checked (`media.service.ts` — local thumbs only) | Checked (`Audio.service.bash` — no HTTP art cache) | Checked (`DBDefs.pm`, compose — confirms local MB mirror schema) | N/A (UI-only) |
| **6. Import & Matching** | Checked (`Distance.cs`, `DistanceCalculator.cs`, `FingerprintingService.cs`, `UpgradeMediaFileService.cs`, `RescanFoldersCommand.cs`) | Checked (`albumReleaseAssignment.ts`, `trackMatching/titleText.ts`) | Checked (`similarity.py`, `acoustid/__init__.py`, `recordings.py`) | Checked (`AudioFileParser.cs`, `StringExtensions.cs`, `PlaylistItemsProvider.cs`) | Checked (`MusicInfoScanner.cpp`) | N/A (no MB matching) | N/A (no MB matching) | N/A (no MB matching) | N/A (no MB matching) | N/A (BitTorrent client) | Checked (`integrity.service.ts` NFC/NFD untracked check) | Checked (`UnmappedFilesCleaner.bash`) | N/A (MB mirror) | N/A (UI-only) |
| **7. DB Writes & Concurrency** | Checked (`DbFactory.cs`, `ConnectionStringFactory.cs`, `ArtistService.cs`, `BasicRepository.cs`) | Checked (`db-sqlite.ts`, `library-search-index.ts`, `library-revision.ts`) | N/A (no SQLite library DB) | Checked (`SqliteDatabaseProvider.cs`, `PessimisticLockBehavior.cs`) | Checked (`sqlitedataset.cpp`) | N/A (JSON queue) | N/A (stateless CLI) | N/A (stateless CLI) | N/A (stateless CLI) | Checked (`dbresumedatastorage.cpp` QSQLITE worker) | Checked (`database.repository.ts` Postgres + `AsyncLock`) | N/A (bash scripts) | Checked (Postgres replication stack) | Checked (confirmed UI-only repo: React/Web Components) |

---

## 1. Downloading

### F-01 [P1] Cancelled, paused, or crashed Apple Music album downloads silently succeed and import partial albums
- **Where:** `api/src/services/providers/apple-music/apple-music-backend.ts:846-858, 900-1060`; `api/src/services/download/download-processor.ts:2488`
- **What goes wrong & when:** `executeProcess` resolves `{ code, completedTracksCount, ... }` on `close` without rejecting when `options.signal?.aborted` is true. `downloadAlbum` never checks `options.signal?.aborted` after `executeProcess` returns and never checks `primaryResult.code !== 0`. Whenever `hasCompletedFiles` is true (e.g., Track 1 of 10 finished before user Pause/Cancel or before `apple-music-downloader` crashed/OOM-exited without matching a `fatalOtherError` regex), `downloadAlbum` calls `handleAppleDecryptSuccess()`, emits `progress: 100`, and resolves normally. `download-processor.ts:2488` does not re-check `entry.cancelRequested || entry.abortController.signal.aborted` after `await this.downloadItem(...)`, handing the partial album directly into import.
- **Reference:** `.ref_tidarr/api/src/services/tiddl.ts:183-197` (requires `code === 0` and `!hasProcessingError`); `.ref_lidarr/src/NzbDrone.Core/Download/CompletedDownloadService.cs:56-61` (only transitions to `ImportPending` when `DownloadItem.Status == DownloadItemStatus.Completed`).
- **Proposed fix:** Reject with `AbortError` when `options.signal?.aborted` in `executeProcess` and after it returns in `downloadAlbum`; fail `downloadAlbum` on `primaryResult.code !== 0` (unless `unavailableTracks.size > 0` and the follow-up loop finished cleanly); guard `download-processor.ts:2488` with `if (entry.cancelRequested || entry.abortController.signal.aborted) throw new Error("Download cancelled")`.

### F-02 [P1] Orphaned grandchild processes (`ffmpeg`, etc.) on cancel/timeout across all 4 provider backends
- **Where:** `api/src/services/download/download-child-process.ts:11-15`; `api/src/services/providers/tidal/tiddl-backend.ts:281-294`; `api/src/services/providers/apple-music/apple-music-backend.ts:709-721, 782-796`; `api/src/services/providers/youtube-music/yt-dlp-backend.ts:364-370`; `api/src/services/providers/deezer/streamrip-backend.ts:384-391, 412`
- **What goes wrong & when:** `spawnDownloadProcess` sets `detached: true` on non-Windows in the download worker, making each downloader a process group leader. `superviseDownloadProcesses` kills the process group (`process.kill(-pid, "SIGKILL")` / `taskkill /T /F`), but only on worker exit. On normal job cancellation, pause, or timeout, all 4 backends call single-PID `cp.kill()` / `child.kill("SIGTERM")`:
  - `tiddl-backend.ts` and `apple-music-backend.ts` have no process-group kill, no `SIGKILL` escalation, leak the `abort` listener on `close`/`error`, and use `shell: true` on Windows (killing only `cmd.exe`).
  - `yt-dlp-backend.ts` escalates to `SIGKILL` after 5s only on `child.pid`, leaving grandchild `ffmpeg` processes orphaned.
  - `streamrip-backend.ts` uses single-PID `SIGKILL` on timeout and single-PID `SIGTERM` without escalation on abort.
- **Reference:** `.ref_tiddl/tiddl/core/utils/ffmpeg.py:9-23` & `.ref_apple-music-downloader/internal/app/convert.go:142` (both spawn `ffmpeg`); `.ref_tidarr/api/src/processing/utils/jobs.ts:329-363` (`killProcess` SIGTERM → 1s SIGKILL + listener cleanup); `.ref_aurral/backend/services/backgroundProcessSupervisor.ts:442-468`.
- **Proposed fix:** Add a shared `terminateDownloadProcess(child, graceMs)` helper in `download-child-process.ts` that signals the process group (`process.kill(-child.pid, "SIGTERM")` → `SIGKILL` on POSIX; `taskkill /PID <pid> /T /F` on win32), checks `signal.aborted` pre-spawn, and removes the `abort` listener on `close`/`error`. Use it in all 4 backends.

### F-03 [P1] Explicit job cancellation never cleans up partial staging files and leaks attempt state
- **Where:** `api/src/services/download/download-processor.ts:2738-2774, 3787-3793`
- **What goes wrong & when:** `cancelJob(commandId)` sets `activeDownload.cancelRequested = true`, adds `commandId` to `this.explicitlyCancelledDownloads`, aborts `abortController`, and calls `CommandQueueManager.cancel(commandId)` (DB `status = 'cancelled'`). When the aborted download enters `processDownloadJob`'s `catch` block (`line 2710`), `entry.cancelRequested && this.isPaused` is `false`, so it enters the `else` branch (`line 2738`) and calls `this.failAttempt(...)`. Because the DB row is already `'cancelled'`, `CommandQueueManager.fail` returns `false`, triggering `if (!failed) return;` (`line 2746`). Lines 2768–2773 (`if (cancelled || ...) await this.cleanupDownloadSourcePath(entry.downloadPath)`) are unreachable for cancelled downloads, `this.clearAttempt(job.id, workerId)` is skipped (leaking `attemptOwners` and `progressBuffer`), and `explicitlyCancelledDownloads` (`line 814`) is never pruned.
- **Reference:** `.ref_tidarr/api/src/processing/core/processing-manager.ts:208-223` (`removeItem` kills process, removes state, and unconditionally runs `await cleanFolder(item.id)`); `.ref_qbittorrent/src/base/bittorrent/sessionimpl.cpp:2580, 2654` (`TorrentRemoveOption::RemoveContent`); `.ref_aurral/backend/services/jobs/queue.ts:81-82, 134-149`.
- **Proposed fix:** Add an explicit `else if (entry.cancelRequested && !this.isPaused)` branch before the `else` failure branch in `processDownloadJob`'s `catch` block to call `this.clearAttempt(job.id, workerId)`, `this.explicitlyCancelledDownloads.delete(job.id)`, and `await this.cleanupDownloadSourcePath(entry.downloadPath)`.

### F-04 [P2] `streamrip-backend.ts`: missed abort during jitter/pre-spawn, fixed 300s wall-clock album timeout, and swallowed non-zero exits on partial albums
- **Where:** `api/src/services/providers/deezer/streamrip-backend.ts:384-391, 412, 443-446, 476-480`
- **What goes wrong & when:** (1) `download()` sleeps `deezerDownloadJitterMs()` without passing `options.signal`, and `runStreamripCommand` registers the `abort` listener without checking `options.signal?.aborted` first, so pre-spawn cancellations run unchecked. (2) Line 476 only throws on non-zero exit when `producedFiles.length === 0`, treating mid-album crashes after 1 track as success. (3) Lines 384–391 enforce a fixed 300s wall-clock `SIGKILL` even though `renderStreamripConfig` forces `concurrency = false`, `max_connections = 1`, `requests_per_minute = 20`, killing large FLAC albums that are actively progressing.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/Download/CompletedDownloadService.cs:56-61`; `.ref_tidarr/api/src/services/tiddl.ts:183-197`; `.ref_aurral/backend/services/backgroundProcessSupervisor.ts:127-130, 442-468` (inactivity watchdog).
- **Proposed fix:** Pass `options.signal` to `sleepMs`, check `options.signal?.aborted` before spawn, convert the 300s timer to an inactivity watchdog reset on stdout/stderr output, and reject non-zero exit codes unless only known per-track unavailable errors occurred.

### F-05 [P2] `tiddl-backend.ts` does not check `AbortSignal` on process `close`, triggering spurious retries or false success on cancel
- **Where:** `api/src/services/providers/tidal/tiddl-backend.ts:286-294, 443-464`; `api/src/services/download/download-failure-policy.ts:144-153, 293-309`
- **What goes wrong & when:** `cp.on("close")` never checks `options.signal?.aborted`. When killed by abort (`code === null`), it rejects with `"tiddl exited with code null"`, which `isDownloadCancellationError` does not recognize, causing `executeWithSameOfferRetries` to classify it as `"transient"`, log a retry warning, and set `downloadState` to `"Retrying TIDAL (1/3)…"`. If `tiddl` races to exit `0` as abort fires, `downloadOne` resolves as success.
- **Reference:** `.ref_tidarr/api/src/processing/utils/jobs.ts:341-346` (detaches close/exit listeners on kill); Discogenius's own `yt-dlp-backend.ts:392-395`.
- **Proposed fix:** Check `if (options.signal?.aborted)` before spawning and as the first check in `cp.on("close")`, rejecting with an `AbortError`.

### F-06 [P3] Cross-provider fallback orphans the failed provider's partial staging directory until restart
- **Where:** `api/src/services/download/download-processor.ts:2889-2896, 3054-3063`
- **What goes wrong & when:** When provider A fails after writing partial files and `downloadItem` falls back to provider B (`lines 3054-3063`), `entry.downloadPath` is overwritten on the next loop iteration (`line 2894`), leaving provider A's staging directory on disk until the next process restart.
- **Reference:** `.ref_tidarr/api/src/processing/core/queue-manager.ts:61-63, 196`; `.ref_arr_scripts/lidarr/TidalVideoDownloader.bash:75-77`.
- **Proposed fix:** Call `await this.cleanupDownloadSourcePath(downloadPath)` before switching to the fallback offer at `download-processor.ts:3054`.

---

## 2. Storing & Moving Files

### F-07 [P1] `FileMutationJournal` & `LibraryCleanupJournal` require `fs.linkSync()` for all moves/staging, hard-failing on SMB/CIFS, exFAT, FUSE, and `fs.protected_hardlinks=1` mounts
- **Where:** `api/src/services/mediafiles/file-mutation-journal.ts:82-86, 102-103, 157-161, 166-167`; `api/src/services/mediafiles/library-cleanup-journal.ts:135-136, 167`
- **What goes wrong & when:** Both journals use `fs.linkSync(src, dst)` + `fs.unlinkSync(src)` for same-device moves, staging, rollback, and publishing the verified `.partial` file after cross-device copy. Only `EXDEV` is caught; `EPERM`, `EOPNOTSUPP`, `ENOTSUP`, `ENOSYS`, and `EMLINK` are rethrown. On SMB/CIFS (without Unix extensions), exFAT, FAT32, WebDAV, FUSE/rclone, or Linux Docker hosts with `fs.protected_hardlinks=1` (default) where library files are owned by another UID, `link(2)` fails even though `rename(2)` works, breaking every rename, move, and cleanup.
- **Reference:** `.ref_aurral/backend/services/downloadUtils.ts:301-306, 397-413` (`publishReadyFile` catches `LINK_UNSUPPORTED = {"EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"}`, checks `lstat(candidate)` to avoid overwrite, and falls back to `fs.rename`); `.ref_lidarr/src/NzbDrone.Common/Disk/DiskTransferService.cs:320-360`.
- **Proposed fix:** Add a shared `LINK_UNSUPPORTED` fallback in `FileMutationJournal` and `LibraryCleanupJournal` that checks `!exists(dst)` via `lstatSync` and falls back to `fs.renameSync(src, dst)`.

### F-08 [P1] Non-atomic cross-device (`EXDEV`) copies write directly to the final destination, risking corrupt/truncated library files and data loss on upgrades
- **Where:** `api/src/services/mediafiles/organizer.ts:1866-1885` (`moveFileBytes`); `api/src/services/mediafiles/import-finalize-service.ts:118-126`; `api/src/services/mediafiles/move-artist-service.ts:99-115, 236-270`
- **What goes wrong & when:**
  - In `organizer.ts:1877-1884` (the primary download→library placement path when `/downloads` and `/music` are separate volumes), the `EXDEV` fallback runs `execFileSync("cp", ["-f", sourcePath, destPath], { timeout: 60_000 })` (or `fs.copyFileSync` on Windows) directly onto `destPath` with no temp file and no size verification. On ENOSPC, SIGKILL, or exceeding 60s on a large 4K video / Hi-Res FLAC over NAS, a truncated file is left at `destPath`, permanently destroying an existing file being upgraded.
  - `import-finalize-service.ts:118-126` similarly calls `fs.copyFileSync(fullPath, destFile)` directly without temp+rename or collision check.
  - `move-artist-service.ts:110-111` calls `fs.cpSync(sourcePath, destinationPath, { recursive: true, force: true })` on `EXDEV`; if it fails partway, `movedRoots` does not include the failed root, so the partial `destinationDir` is never cleaned up on rollback.
- **Reference:** `.ref_aurral/backend/services/downloadUtils.ts:442-453` (`copyAndPublish`: temp file in target dir → size check → atomic rename → cleanup in `finally`); `.ref_lidarr/src/NzbDrone.Common/Disk/DiskTransferService.cs:465-481` (`TryCopyFileVerified`/`RollbackCopy`); `.ref_immich/server/src/cores/storage.core.ts:242-265`.
- **Proposed fix:** Copy cross-device files to a hidden temp file in `path.dirname(destPath)` (matching `isMediaRewriteTemporaryName`), verify size + `fsync`, atomically `fs.renameSync` onto `destPath`, clean up temp in `finally`, and remove the 60s `cp` shell-out. For `moveDirectoryCrossDevice`, copy into a sibling staging dir before renaming into place and clean up on failure.

### F-09 [P2] Windows reserved device names (`CON`, `NUL`, `AUX`, `PRN`, `COM1-9`, `LPT1-9`) bypass sanitization; control chars & trailing dots leak in `artist-paths.ts`
- **Where:** `api/src/services/config/naming.ts:82, 106-134, 1296-1308`; `api/src/services/music/artist-paths.ts:25-30, 101-120`
- **What goes wrong & when:** `ReservedDeviceNameRegex = /^(?:aux|com[1-9]|con|lpt[1-9]|nul|prn)\./i` requires a literal trailing dot. Because `cleanPathSegment` runs on folder segments (no dot) and on file stems *before* `.flac`/`.mp4` is appended, bare names like `"CON"` or `"NUL"` pass untouched and become `CON/` or `AUX.flac`, failing on Windows/NTFS/SMB. `cleanFileName` also fails to strip ASCII control chars (`\x00-\x1f`, `\x7f`), and `artist-paths.ts:sanitizeSegment` skips trailing dots/spaces, control chars, reserved names, and 255-byte component capping.
- **Reference:** `.ref_picard/picard/util/filenaming.py:553-598` (`WINDOWS_FORBIDDEN_NAMES_RE` uses `(?=$|[\.{separators}])` including `COM¹-³`/`LPT¹-³`); `.ref_qbittorrent/src/base/utils/fs.cpp:69-108`; `.ref_yt-dlp/yt_dlp/utils/_utils.py:648-657, 703`.
- **Proposed fix:** Change `ReservedDeviceNameRegex` to `/^(?:aux|com[1-9¹²³]|con|lpt[1-9¹²³]|nul|prn)(?=$|\.)/i`, strip `[\x00-\x1f\x7f]` in `cleanFileName`, and route `normalizeArtistFolderInput` through `cleanPathSegment` + `capPathComponent`.

### F-10 [P2] `MoveArtistService` lacks parent/child self-move validation (`A` → `A/B` or `A/B` → `A`)
- **Where:** `api/src/services/music/artist-paths.ts:138-140`; `api/src/services/mediafiles/move-artist-service.ts:135-145, 215-248`
- **What goes wrong & when:** `findArtistPathConflict` skips the artist being moved. Moving `Bastille` → `Bastille/Sub` persists the new path in DB, queues `MoveArtist`, and fails at runtime with `EINVAL`; moving `Bastille/Sub` → `Bastille` fails because `destinationDir` already exists and is non-empty.
- **Reference:** `.ref_lidarr/src/NzbDrone.Common/Disk/DiskTransferService.cs:297-300` (`if (sourcePath.IsParentPath(targetPath)) throw new IOException(...)`).
- **Proposed fix:** Reject moves where `nextPath` is a parent or child of `currentPath` in `MoveArtistService.moveArtist()` (or stage via a sibling temp directory when reparenting).

### F-11 [P2] `normalizeComparablePath` defaults to case-sensitive on macOS and Linux SMB/CIFS mounts, causing silent artist folder collisions
- **Where:** `api/src/services/mediafiles/path-utils.ts:163-168`; `api/src/services/music/artist-paths.ts:123, 147`; `api/src/services/mediafiles/library-paths.ts:42-47`
- **What goes wrong & when:** `caseInsensitive ?? (process.platform === "win32")` treats macOS (APFS case-insensitive) and Docker/Linux mounting SMB/CIFS/NTFS/exFAT shares as case-sensitive. `findArtistPathConflict` allows `"BASTILLE"` and `"Bastille"` to collide into one folder on disk, and `isWithinRoot` misses case-only root mismatches.
- **Reference:** `.ref_aurral/backend/services/downloadPaths.ts:131-147` (always folds case + NFKC); `.ref_lidarr/src/NzbDrone.Common/Disk/DiskTransferService.cs:54`.
- **Proposed fix:** Always fold case for artist-path conflict checks (and pass `isCaseInsensitivePath(root)` in `isWithinRoot`).

### F-12 [P2] `renameToCanonicalCase` builds drive-relative paths on Windows root segments (`C:` vs `C:\`) and lacks directory-level locking / crash recovery
- **Where:** `api/src/services/mediafiles/path-utils.ts:135-160`; `api/src/services/mediafiles/rename-track-file-service.ts:787-801`
- **What goes wrong & when:** At `index = 1` on Windows (`["C:", "Music", ...]`), `path.join("C:", ".discogenius-case-...")` produces `"C:.discogenius-case-..."` (drive-relative, not `C:\`). Furthermore, `renameToCanonicalCase` renames parent directories via `.discogenius-case-<pid>-<index>` while `rename-track-file-service.ts:790` only holds single-file locks, exposing sibling tracks to `ENOENT` mid-hop and leaving unjournaled `.discogenius-case-*` directories on crash.
- **Reference:** `.ref_picard/picard/util/filenaming.py:456-495` (`move_ensure_casing`).
- **Proposed fix:** Append `path.sep` when `parent` matches `/^[A-Za-z]:$/`, hold `withAlbumFolders` when renaming parent segments, and register `.discogenius-case-*` for recovery.

### F-13 [P3] Non-atomic 2-step swap in `quality-profile-transcoder.ts`, direct `writeFileSync` in `metadata-files.ts`, and unrecognized temp prefixes
- **Where:** `api/src/services/mediafiles/quality-profile-transcoder.ts:137-146`; `api/src/services/mediafiles/metadata-files.ts:143, 391`; `api/src/services/mediafiles/media-file-rewrite.ts:12-15`; `api/src/services/mediafiles/file-pass-pool.ts:92`
- **What goes wrong & when:** `quality-profile-transcoder.ts:138-140` moves `inputPath → backupPath` before `temporaryPath → inputPath`, leaving the original stranded at `.discogenius-source-*` on crash. `isMediaRewriteTemporaryName` misses `.discogenius-source-*`, `.discogenius-transcode-*`, and `.discogenius-case-*`, so crashed temp files get indexed as unmapped media. `metadata-files.ts:143, 391` write NFO/cover files directly via `fs.writeFileSync` instead of temp+rename.
- **Reference:** Discogenius's own `api/src/services/mediafiles/media-file-rewrite.ts:55-68` (`replaceMediaFile`); `.ref_aurral/backend/services/downloadUtils.ts:442-453`.
- **Proposed fix:** Reuse `replaceMediaFile` in `quality-profile-transcoder.ts` for `sameExtension`, use temp+rename in `metadata-files.ts`, and align all `.discogenius-*` temp prefixes with `isMediaRewriteTemporaryName`.

---

## 3. Converting & Transcoding

### F-14 [P1] `convertToMp4()` writes in-place without atomic temp swap, lacks `maxBuffer`/`timeout`/`-nostdin`/`-loglevel error`, and drops metadata/faststart
- **Where:** `api/src/services/mediafiles/audioUtils.ts:1115-1136` (callers: `api/src/services/mediafiles/organizer.ts:862, 4029`)
- **What goes wrong & when:** Uses `execFile` with default 1 MiB `maxBuffer`, no `timeout`, no `-nostdin`, and default `info` loglevel. Long/high-bitrate videos overflow `maxBuffer` (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`), and corrupt streams hang forever while holding `withHddIoPermit` and album folder locks. Writes directly to `outputPath` (leaving a truncated `.mp4` in the library on failure), omits `-movflags +faststart` and `-map_metadata 0`, passes obsolete `-strict experimental`, and unconditionally re-encodes audio to default 128 kbps AAC even when already AAC.
- **Reference:** `.ref_yt-dlp/yt_dlp/postprocessor/ffmpeg.py:325-360, 514, 826` (`.temp` + `os.replace`, `-movflags +faststart`); `.ref_tiddl/tiddl/core/utils/ffmpeg.py:51-58, 76-82`; `.ref_arr_scripts/lidarr/Audio.service.bash:680-705`.
- **Proposed fix:** Rewrite `convertToMp4` using `spawn` + sibling temp file + atomic rename (cleanup on error), `-nostdin -hide_banner -loglevel error`, bounded stderr, timeout, `-map 0:v:0 -map 0:a:0? -map_metadata 0 -movflags +faststart`, and copy AAC audio or set an explicit `-b:a`.

### F-15 [P1] `TrackFiles.bitrate` unit mismatch (kbps vs bps) corrupts lossless-conversion bitrate and breaks `isSameMeasuredDelivery()` for lossy files
- **Where:** `api/src/services/mediafiles/lossless-library-conversion.ts:208`; `api/src/services/music/acquisition-file-verification.ts:99-105, 186-188`
- **What goes wrong & when:** `organizer.ts:906`, `audioUtils.ts:261`, and `library-quality-conform.ts:75` store `TrackFiles.bitrate` in **bps** (e.g. `160000`). `lossless-library-conversion.ts:208` computes `Math.round((stat.size * 8) / row.duration / 1000)` (**kbps**, 1000× too small) and writes it to `TrackFiles.bitrate`. Conversely, `acquisition-file-verification.ts:187` converts `metrics.bitrate / 1000` (kbps) for `actual`, but `isSameMeasuredDelivery` (`line 100`) passes raw `file.bitrate` (**bps**) into `observedFactsFromFile` (which expects kbps). Comparing `Math.abs(147000 - 147) <= 1` always returns `false` for lossy files, triggering false verification failures / re-downloads.
- **Reference:** `.ref_jellyfin/MediaBrowser.MediaEncoding/Probing/ProbeResultNormalizer.cs:357` (uniformly keeps `BitRate` in bps).
- **Proposed fix:** Remove `/ 1000` in `lossless-library-conversion.ts:208` so `TrackFiles.bitrate` is uniformly bps, and pass `file.bitrate == null ? null : file.bitrate / 1000` in `acquisition-file-verification.ts:100`.

### F-16 [P1] `quality-profile-transcoder.ts` + `conformExistingTrackFile()` permanently strip embedded cover art & MP4 custom tags without clearing `managed_tag_fingerprint`
- **Where:** `api/src/services/mediafiles/quality-profile-transcoder.ts:30-59`; `api/src/services/mediafiles/library-quality-conform.ts:64-126`
- **What goes wrong & when:** `buildFfmpegArgs` passes `-map 0:a:0 -map_metadata 0 -vn`, stripping embedded cover art (`attached_pic`) on every quality-profile transcode (FLAC, ALAC, AAC, MP3). For `.m4a`, it omits `-movflags +faststart+use_metadata_tags`, dropping MusicBrainz `mdta` tags. `conformExistingTrackFile` never calls `carryMediaTags`, never re-embeds cover art, and leaves `managed_tag_fingerprint` unchanged in `TrackFiles`, so `AudioTagService` never repairs the stripped file.
- **Reference:** `.ref_apple-music-downloader/internal/app/convert.go:26-85` (preserves cover art via `-map 0 -c:v copy -disposition:v attached_pic` for FLAC/MP3, `-vn` only for Opus/WAV); `.ref_arr_scripts/lidarr/Audio.service.bash:680-686`.
- **Proposed fix:** Call `carryMediaTags` (or map attached pictures for FLAC/MP3/M4A), pass `-movflags +faststart+use_metadata_tags` for `.m4a`, and clear `managed_tag_fingerprint = NULL` (or retag) in `conformExistingTrackFile`.

### F-17 [P2] `encodeLosslessAsFlac()` leaks an orphan child process on early error, and lossless/quality transcoders have no timeout
- **Where:** `api/src/services/mediafiles/lossless-flac-encoder.ts:53-59, 137-177`; `api/src/services/mediafiles/quality-profile-transcoder.ts:62-97`
- **What goes wrong & when:** `Promise.all([waitForExit(decoder), waitForExit(encoder)])` rejects immediately when either process errors, cleaning up `temporaryPath` without killing the surviving sibling. Neither `probeLosslessSource`, `encodeLosslessAsFlac`, nor `runFfmpeg` has a timeout, and cancellation sends `SIGTERM` without `SIGKILL` escalation.
- **Reference:** `.ref_immich/server/src/services/transcoding.service.ts:339`; Discogenius's own `api/src/services/mediafiles/media-file-rewrite.ts:97-105`.
- **Proposed fix:** Kill any still-running `decoder`/`encoder` in `catch`/`finally`, and add timeouts + `SIGKILL` escalation to `probeLosslessSource`, `encodeLosslessAsFlac`, and `runFfmpeg`.

### F-18 [P2] AC-4 spatial audio files are misclassified as `UNKNOWN` by `observedFactsFromFile()` / `deriveQuality()`
- **Where:** `api/src/services/providers/audio-facts.ts:450-460, 499-509`; `api/src/services/mediafiles/audioUtils.ts:35-36, 378-383`
- **What goes wrong & when:** `audioUtils.ts:35-36` recognizes `.ac4` / `ac4` as spatial audio, but `audio-facts.ts` omits `ac4` from `CODEC_ALIASES` and `declaredImmersiveFormat`. `deriveQuality` sees `measured.codec == null` and returns `'UNKNOWN'` instead of `'DOLBY_ATMOS'` / spatial.
- **Reference:** `.ref_kodi/xbmc/cores/VideoPlayer/DVDDemuxers/DVDDemux.cpp:28-35, 76-80` (`AV_CODEC_ID_AC4`, `AV_PROFILE_EAC3_DDP_ATMOS`, `AV_PROFILE_TRUEHD_ATMOS`); `.ref_jellyfin/MediaBrowser.MediaEncoding/Encoder/EncoderValidator.cs:34`.
- **Proposed fix:** Add `"ac4"` (and `"truehd"` if needed) to `AudioCodec`/`CODEC_ALIASES` and handle AC-4 immersive profiles in `declaredImmersiveFormat`.

### F-19 [P2] `embedVideoThumbnail()` hardcodes `-c:v:1` / `-disposition:v:1` and strips custom MP4 `mdta` tags
- **Where:** `api/src/services/mediafiles/audioUtils.ts:1066-1080`
- **What goes wrong & when:** Assumes input 0 has exactly 1 video stream; on multi-video-stream containers, `-c:v:1 mjpeg` re-encodes an existing video stream and attaches the disposition to the wrong stream. Also omits `-movflags use_metadata_tags+faststart`, stripping custom `mdta` tags on MP4/M4V.
- **Reference:** `.ref_yt-dlp/yt_dlp/postprocessor/ffmpeg.py:338`; `.ref_apple-music-downloader/internal/app/convert.go:72`.
- **Proposed fix:** Probe input video stream count `n` to target `-c:v:${n}` / `-disposition:v:${n}`, and include `-movflags use_metadata_tags+faststart`.

### F-20 [P3] Missing `file:` filename-prefix protection, missing `-nostdin` on `execFile` ffmpeg calls, and unbounded `stderr` in browser audio transcode
- **Where:** `api/src/services/mediafiles/audioUtils.ts:95, 134, 240, 326, 520, 624, 773, 1066, 1115, 1138`; `api/src/routes/library-files.ts:428-445`
- **What goes wrong & when:** Bare local file paths passed to ffmpeg/ffprobe fail if relative paths start with `-` or contain `:`. `prepareEmbeddedAudioCover` and `convertToMp4` omit `-nostdin`. `library-files.ts:428` appends `stderr += chunk.toString()` unboundedly during live browser transcode.
- **Reference:** `.ref_yt-dlp/yt_dlp/postprocessor/ffmpeg.py:366-373` (`_ffmpeg_filename_argument`); `.ref_jellyfin/MediaBrowser.MediaEncoding/Subtitles/SubtitleEncoder.cs:867, 890`.
- **Proposed fix:** Add a `file:` prefix helper for local ffmpeg/ffprobe paths, pass `-nostdin` everywhere, and cap `stderr` in `library-files.ts:428` with `.slice(-8192)`.

---

## 4. Tagging & Labeling

### F-21 [P1] Retagging fails verification on existing ID3v2.3 MP3s with multiple composers, labels, lyricists, conductors, or remixers
- **Where:** `api/src/services/mediafiles/media-tag-io.ts:168-199, 473-479, 593, 639-642`
- **What goes wrong & when:** Existing ID3v2.3 MP3s retain `tag.version === 3`. `setId3Value` (`line 476`) joins multi-value standard text frames (`TCOM`, `TEXT`, `TSOC`, `TPE3`, `TPE4`, `TPUB`/`publisher`) with `"/"`, then `verifyTagLibValuesInFile` (`line 640`) reads back `"Alice/Bob"` and calls `tagValues()`, which only splits on `";"` because those keys are not in `SLASH_LIST_FIELD_NAMES` (`line 178`). Verification throws `Multi-value verification failed`, and MP3 has no Mutagen/FFmpeg fallback (`audioUtils.ts:551`), failing the retag.
- **Reference:** `.ref_picard/picard/formats/id3.py:679-711` (single consistent `id3v23_join_with` separator `"; "` for writing and comparing).
- **Proposed fix:** Use the same separator rule as `setId3UserText` (`line 402`) in `setId3Value`: `SLASH_LIST_FIELD_NAMES.has(multiValueFieldName(lower)) ? "/" : "; "`.

### F-22 [P1] Mutagen fallback collapses multi-value tags into single strings on MP4/M4A (including Atmos/mdta files) and Vorbis/FLAC/Opus
- **Where:** `api/src/services/mediafiles/mutagen-cover-bridge.py:127-140, 185-194`
- **What goes wrong & when:** Every MP4/M4A with an FFmpeg `mdta` `keys` atom (including remuxed/Atmos M4As) bypasses TagLib (`media-tag-io.ts:258`) and writes via `mutagen-cover-bridge.py`. In `mp4_value()` (`lines 129-134`), only `ISRC`, `MusicBrainz Artist Id`, `MusicBrainz Album Artist Id`, and `release_type` are split into multiple atoms; all other multi-value tags (`ARTISTS`, `ALBUMARTISTS`, `LABEL`, `CATALOGNUMBER`, `LYRICIST`, `PRODUCER`, `ENGINEER`, `MIXER`, `REMIXER`, `CONDUCTOR`, `MusicBrainz Work Id`, `©gen`, `©wrt`, etc.) are written as a single semicolon-joined string. The same omission affects `write_metadata()` for FLAC/Opus/Ogg (`lines 185-194`).
- **Reference:** `.ref_picard/picard/formats/mp4.py:302-329` and `.ref_picard/picard/formats/vorbis.py`; `.ref_jellyfin/MediaBrowser.Providers/MediaInfo/AudioFileProber.cs:209-232`; `.ref_kodi/xbmc/music/tags/TagLoaderTagLib.cpp:910-949`.
- **Proposed fix:** Pass already-split `string[]` values in the JSON payload (or mirror `MULTI_VALUE_FIELD_NAMES` / `SLASH_LIST_FIELD_NAMES` in `mutagen-cover-bridge.py`) so both MP4 and Xiph writers emit one atom/comment per value.

### F-23 [P1] ID3v2.3 MP3s receive invalid ID3v2.4-only frames (`TMCL`, `TIPL`, `TDOR`) and lose month/day in `TYER`
- **Where:** `api/src/services/mediafiles/media-tag-io.ts:428-438, 454-466, 473-481`
- **What goes wrong & when:** On existing ID3v2.3 MP3s (`tag.version < 4`), `setId3Value` writes ID3v2.4-only frames `TMCL`, `TIPL` (v2.3 uses `IPLS`), and `TDOR` (v2.3 uses `TORY`), and writes only 4-char `TYER` without `TDAT` (`DDMM`), losing month/day.
- **Reference:** `.ref_picard/picard/formats/id3.py:698-702, 920-935`; `.ref_picard/picard/formats/mutagenext/compatid3.py:63-70`.
- **Proposed fix:** For `tag.version < 4`, map `TDOR` → `TORY` (4-digit year), write `TDAT` (`DDMM`) alongside `TYER`, and combine `TIPL` + `TMCL` into `IPLS` (or upgrade ID3v2.3 tags to ID3v2.4 consistently).

### F-24 [P2] `mutagen-cover-bridge.py` forces `v2_version=3` when replacing MP3 cover art, silently downgrading ID3v2.4 tags
- **Where:** `api/src/services/mediafiles/mutagen-cover-bridge.py:63` (called via `api/src/services/mediafiles/audioUtils.ts:815`)
- **What goes wrong & when:** When TagLib cover embedding falls back to Mutagen, `replace_cover` saves with `tags.save(media_path, v2_version=3)`, downgrading Discogenius's own ID3v2.4 MP3 tags to ID3v2.3 and corrupting v2.4 multi-value / `TSST` / `TMCL` / `TIPL` / `TDRC` / `TDOR` frames.
- **Reference:** `.ref_picard/picard/formats/id3.py:679-685`.
- **Proposed fix:** Preserve `v2_version = 3 if tags.version < (2, 4, 0) else 4` in `replace_cover`.

### F-25 [P2] Non-explicit M4A/MP4 tracks are tagged as `rtng = 2` ("Clean / Censored") instead of `0` ("None")
- **Where:** `api/src/services/mediafiles/audio-tag-service.ts:3539-3547`
- **What goes wrong & when:** `String(Number(row.media_explicit) ? 1 : 2)` writes `rtng = 2` ("Clean/Edited") for every ordinary non-explicit M4A/MP4 track instead of `0` ("None/Unrated"), wrongly badging all non-explicit tracks as "Clean" in Apple Music / iTunes / Plex.
- **Reference:** `.ref_apple-music-downloader/internal/app/media.go:240-246` and `mv.go:215-221` (`ItunesAdvisoryNone = 0`, `Explicit = 1`, `Clean = 2`).
- **Proposed fix:** Write `rtng = "1"` when explicit and `"0"` (or omit `rtng`) when not explicit, unless clean-edition metadata is known.

### F-26 [P2] Kodi cannot read artist MBID or sort name from Discogenius `artist.nfo` due to XML element name/case mismatch
- **Where:** `api/src/services/mediafiles/metadata-files.ts:697-706` (`saveArtistNfoFile`)
- **What goes wrong & when:** Writes `<musicbrainzartistid>` (lowercase) and `<sorttitle>`. Kodi's case-sensitive TinyXML parser queries `<musicBrainzArtistID>` and `<sortname>`, silently dropping both fields.
- **Reference:** `.ref_kodi/xbmc/music/Artist.cpp:79-81, 133`; `.ref_jellyfin/MediaBrowser.XbmcMetadata/Parsers/BaseNfoParser.cs:646-652` (case-insensitive `_validProviderIds`).
- **Proposed fix:** Emit `<musicBrainzArtistID>` (Jellyfin matches case-insensitively) and `<sortname>` alongside `<sorttitle>`.

### F-27 [P2] NFO XML serializer does not strip illegal XML 1.0 control characters
- **Where:** `api/src/services/mediafiles/metadata-files.ts:95-102` (`escapeXml`)
- **What goes wrong & when:** Control characters (`\x00-\x08`, `\x0B`, `\x0C`, `\x0E-\x1F`, `\uFFFE`, `\uFFFF`) in biographies/reviews/titles are written verbatim, producing malformed XML 1.0 that causes Jellyfin's `XmlReader` and Kodi's `TinyXML` to fail parsing the entire NFO.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/Extras/Metadata/Consumers/Xbmc/XbmcMetadata.cs:110-175`; `.ref_jellyfin/MediaBrowser.XbmcMetadata/Savers/BaseNfoSaver.cs`.
- **Proposed fix:** Strip `[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]` inside `escapeXml()`.

### F-28 [P3] `.m4v` / `.mov` music videos get Vorbis-style tag keys instead of MP4 iTunes atoms
- **Where:** `api/src/services/mediafiles/audio-tag-service.ts:2583`; `api/src/services/mediafiles/media-tag-io.ts:55`; vs `api/src/services/mediafiles/video-tag-service.ts:55`
- **What goes wrong & when:** `VideoTagService` treats `.m4v`/`.mov` as MP4 family, but `isM4a` (`audio-tag-service.ts:2583`) and `MP4_EXTENSIONS` (`media-tag-io.ts:55`) only include `.m4a`/`.mp4`, so `.m4v`/`.mov` videos receive raw Vorbis keys and bypass TagLib.
- **Reference:** `.ref_picard/picard/formats/mp4.py:76` (`EXTENSIONS = (".m4a", ".m4b", ".m4p", ".m4v", ".m4r", ".mp4")`).
- **Proposed fix:** Include `.m4v` (and `.mov` where supported) in `isM4a` and `MP4_EXTENSIONS`.

### F-29 [P3] `carryMediaTags` silently drops ID3 `TIPL` (producer/engineer/mixer/arranger/DJ-mixer) credits when carrying tags to FLAC
- **Where:** `api/src/services/mediafiles/media-tag-io.ts:1571-1575` (`nativeEntriesAsVorbis`)
- **What goes wrong & when:** Returns `id === "TMCL" ? [["PERFORMER", credits]] : []`, discarding all `TIPL` entries instead of mapping them to Vorbis `PRODUCER`/`ENGINEER`/`MIXER`/`DJMIXER`/`ARRANGER`.
- **Reference:** `.ref_picard/picard/formats/id3.py:249-256` (`_tipl_roles`).
- **Proposed fix:** Map `TIPL` role pairs to their corresponding Vorbis fields in `nativeEntriesAsVorbis`.

---

## 5. Fetching Metadata & Artwork Files

### F-30 [P1] SSRF bypass, unvalidated redirects, and response body leak in `fetchArtworkWithFallbacks`
- **Where:** `api/src/services/metadata/media-cover-image.ts:138-159` (called by `media-cover-service.ts:743` and `media-cover-materialization.ts:53`)
- **What goes wrong & when:** Unlike `media-cover-proxy.ts` (which uses DNS-pinned `fetchPublicHttpUrl`), `fetchArtworkWithFallbacks` calls raw `fetch(candidate, { redirect: "follow" })`. Because `normalizeArtworkUrl` (`media-cover-service.ts:1414-1431`) accepts any `http(s)://` URL, manual overrides, untrusted metadata URLs, or public URLs redirecting to `127.0.0.1` / `169.254.169.254` / RFC1918 bypass SSRF protection during caching and sidecar materialization. Also, when `!response.ok`, `response.body` is never cancelled, leaking undici sockets.
- **Reference:** `.ref_aurral/backend/services/imageProxyService.ts:581-715` (`parseSafeRemoteUrl`, `fetchImageHopViaNode` with `safeLookup`, `await response.cancel()` on every non-OK/redirect response).
- **Proposed fix:** Route `fetchArtworkWithFallbacks` through `fetchPublicHttpUrl` (`maxRedirects: 5`) and cancel `response.body` on every non-OK response.

### F-31 [P1] Swallowed errors in `ensureCachedMediaCover` return stale `existing?.url`, poisoning fallback chains and deleting stored provider fallbacks
- **Where:** `api/src/services/metadata/media-cover-service.ts:750-754, 1890-1921, 1950-1957, 2258-2269, 2609-2620`
- **What goes wrong & when:** If `readArtworkBuffer`, `decodeArtworkImage`, or `commitArtworkProxies` throws (e.g., 200 OK HTML error page, corrupt image, or >32 MiB payload), `ensureCachedMediaCover`'s `catch` returns `existing?.url ?? null` — a truthy local URL pointing to the *previous* cached cover. Callers treat any non-null return as success: `resolveCanonical()` (`lines 1911-1921`) short-circuits and skips `servarrMetadataUrl` / Cover Art Archive, and `resolveCanonicalOwner()` (`lines 1951-1956`) calls `discardProviderFallbackArtwork("Albums", ...)`, deleting the album's stored provider fallback metadata even though the canonical fetch failed.
- **Reference:** `.ref_aurral/backend/services/releaseGroupCoverService.ts:127-164`; `.ref_kodi/xbmc/TextureCache.cpp:208-212` (returns empty string on cache failure).
- **Proposed fix:** Return `null` from `ensureCachedMediaCover` on error; let the top-level resolver's final fallback (`lines 1966, 2282, 2645`) preserve the existing cached image only after all candidates are exhausted.

### F-32 [P1] Unthrottled direct `musicbrainz.org/ws/2` burst loop, hardcoded User-Agent, and missing 503/Retry-After handling in `getArtistLocaleAliases`
- **Where:** `api/src/services/catalog/servarr-metadata-catalog-provider.ts:52-98` (related: `api/src/services/metadata/musicbrainz-video-service.ts:163-191`)
- **What goes wrong & when:** `getArtistLocaleAliases` loops over `uniqueMbids` and hits `https://musicbrainz.org/ws/2/artist/{mbid}?inc=aliases&fmt=json` directly with zero rate limiting (bypassing `scheduleMusicBrainzRequest`), hardcodes `"User-Agent": "Discogenius/1.0 (...)"` instead of `getDiscogeniusUserAgent(...)`, and ignores HTTP 503 / `Retry-After` (silently dropping aliases and risking IP throttling/bans). In `musicbrainz-video-service.ts:163-191`, `fetchMusicBrainzJson` retries non-transient 400/404s and ignores `Retry-After`.
- **Reference:** `.ref_aurral/backend/services/apiClients/musicbrainzHttp.ts` (`musicbrainzLimiter = createRateLimiter(1000)`, 503 backoff, dynamic User-Agent); `.ref_picard/picard/webservice/ratecontrol.py` (`REQUEST_DELAY_MINIMUM = 1000`).
- **Proposed fix:** Route `getArtistLocaleAliases` through `scheduleMusicBrainzRequest`, use `getDiscogeniusUserAgent(...)`, and reuse `withBoundedMbRetry` (respecting `Retry-After`, retrying only 429/502/503/504/network errors) in both files.

### F-33 [P2] `outbound-http.ts` clears the timeout on response headers, allowing stalled upstream bodies to hang forever
- **Where:** `api/src/security/outbound-http.ts:144-169` (affects `api/src/routes/media-cover-proxy.ts:64-81`)
- **What goes wrong & when:** `requestPinned()` calls `clearTimeout(timer)` in the response callback as soon as headers arrive, before reading body bytes. `readBodyWithLimit` (`media-cover-proxy.ts:81`) then reads the body with no timeout, so a stalled upstream hangs the request and socket indefinitely.
- **Reference:** `.ref_aurral/backend/services/imageProxyService.ts:651-715` (single `AbortController` timeout across redirects, headers, and body read, cleared only in `finally`).
- **Proposed fix:** Keep the timeout active until the upstream response stream ends/closes (or pass an `AbortSignal` covering the full body read).

### F-34 [P2] `media-cover-proxy.ts` serves missing `Content-Type`, 0-byte, and non-image responses with 24h `Cache-Control` and leaks error bodies
- **Where:** `api/src/routes/media-cover-proxy.ts:68-89`; `api/src/services/metadata/media-cover-image.ts:24-40, 138-159`
- **What goes wrong & when:** Line 69 returns `502` on `!response.ok` without cancelling `response.body`. Line 77 skips `Content-Type` validation whenever the header is absent (`null`), defaulting to `image/jpeg`. Neither `buffer.length > 0` nor image magic bytes are checked before serving `200 OK` with `Cache-Control: public, max-age=86400`. `fetchArtworkWithFallbacks` similarly downloads up to 32 MiB before checking `Content-Type`.
- **Reference:** `.ref_aurral/backend/services/imageProxyService.ts:422-452, 697-706`; `.ref_jellyfin/MediaBrowser.Providers/Manager/ProviderManager.cs:225-259`.
- **Proposed fix:** Cancel `response.body` on `!response.ok`; reject 0-byte bodies and missing/non-image `Content-Type` (or verify image magic bytes when `application/octet-stream`/absent) in both `media-cover-proxy.ts` and `fetchArtworkWithFallbacks`.

### F-35 [P2] Missing in-flight deduplication (thundering herd) and negative-cache TTL for 404/failed artwork
- **Where:** `api/src/services/metadata/media-cover-service.ts:700-756, 1830-1968, 2250-2283`
- **What goes wrong & when:** Concurrent refreshes/requests for the same cover all fetch, decode, resize, and race on `commitArtworkProxies` (no in-flight `Map`). Additionally, 404s from Cover Art Archive are never negative-cached with a TTL, causing repeated network storms on every refresh for releases without CAA art.
- **Reference:** `.ref_aurral/backend/services/imageProxyService.ts:44-52` (`inflightRequests`), `releaseGroupCoverService.ts:24-27, 163-180` (`"NOT_FOUND"` negative cache); `.ref_jellyfin/MediaBrowser.Providers/Manager/ProviderManager.cs:192`; `.ref_kodi/xbmc/TextureCache.cpp:163-173`.
- **Proposed fix:** Add an in-flight `Map<string, Promise<string | null>>` in `ensureCachedMediaCover` and a bounded TTL negative cache for 404/failed remote artwork URLs.

### F-36 [P3] `media-cover-proxy.ts` redirect limit (`maxRedirects: 3`) is too tight for Cover Art Archive chains
- **Where:** `api/src/routes/media-cover-proxy.ts:70`
- **What goes wrong & when:** Cover Art Archive URLs (`coverartarchive.org` → `archive.org/download` → `ia*.us.archive.org`, plus HTTP→HTTPS/regional hops) can require 3–4 redirects; `maxRedirects: 3` fails valid covers with 502.
- **Reference:** `.ref_aurral/backend/services/imageProxyService.ts:32` (`MAX_REDIRECTS = 5`).
- **Proposed fix:** Raise `maxRedirects` to `5` in `media-cover-proxy.ts` (and `fetchArtworkWithFallbacks`).

---

## 6. Import & Matching

### F-37 [P1] Non-Latin track titles normalize to `""` and `stringSimilarity("", "")` returns `1.0`, causing false track matches
- **Where:** `api/src/services/mediafiles/import-matching-utils.ts:113-118, 141-155`; `api/src/services/music/provider-track-matcher.ts:392-450`; `api/src/services/import-decision/engine.ts:10-19`
- **What goes wrong & when:** `normalizeComparableText` strips `[^a-z0-9\s]` without NFD diacritic folding or Unicode letter classes. Any non-Latin title (Japanese, Korean, Cyrillic, Greek, Arabic, Chinese) normalizes to `""`, and `stringSimilarity("", "")` returns `1.0` (`if (longer.length === 0) return 1.0`). Two unrelated non-Latin tracks (e.g., `"桜"` vs `"東京"`) get `titleSim = 1.0`, scoring `0.95` when position+duration align or `0.75 >= 0.55` even when position and duration disagree. Accented Latin titles (`Café`, `Björk`) are similarly mangled.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/MediaFiles/TrackImport/Identification/Distance.cs:111-118`; `.ref_picard/picard/similarity.py:29-53` (`similarity2` returns `0.0` on empty); `.ref_aurral/backend/services/trackMatching/titleText.ts:6-11` (`/[^\p{L}\p{N}]+/gu`).
- **Proposed fix:** Use `.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")` and `/[^\p{L}\p{N}\s]/gu` in `normalizeComparableText` (matching `lidarr-distance.ts:66`), and return `0` from `stringSimilarity("", "")` when both strings are empty.

### F-38 [P1] Race condition between `RescanFolders` (`DiskScanService`) and active `ImportDownload` (`OrganizerService`)
- **Where:** `api/src/services/commands/command-registry.ts:239-247, 420-448`; `api/src/services/commands/command.ts:153-168`; `api/src/services/mediafiles/organizer.ts:1865-1891, 2717-2818`; `api/src/services/mediafiles/library-scan.ts:88-90, 988-1035, 1344-1790`
- **What goes wrong & when:** `ImportDownload`, `ImportUnmappedFiles`, and `RescanFolders` all declare `diskScope: "folder"` and `requiresDiskAccess: false`, allowing them to run concurrently. `OrganizerService.moveFileCrossDevice` acquires `withAlbumFolders(...)` and copies directly to the final `.flac` path *before* `persistLibraryFile` commits `TrackFiles`, but `DiskScanService` never acquires `withAlbumFolders` or `withMediaFileLock`. A concurrent `RescanFolders` sees `existingPaths.has(resolved) === false`, probes a half-written/unregistered file, and records it in `UnmappedFiles` or `ExtraFiles` (`duplicate`), or races with `unlinkRetiredLibraryFiles`.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/MediaFiles/Commands/RescanFoldersCommand.cs:29` & `DownloadedAlbumsScanCommand.cs:12` (both `RequiresDiskAccess => true`).
- **Proposed fix:** Acquire `withAlbumFolders` per album directory in `DiskScanService` (paired with atomic `.partial` staging in F-08), or serialize `RescanFolders` against `ImportDownload`/`ImportUnmappedFiles` on overlapping artists/folders.

### F-39 [P1] Manual import replacement deletes files from OTHER editions of the same release group
- **Where:** `api/src/services/mediafiles/canonical-manual-import-service.ts:436-465` (`stepAsideExistingFiles`, `finishReplacement`)
- **What goes wrong & when:** `stepAsideExistingFiles` queries `TrackFiles WHERE library_id = ? AND release_group_id = ? AND file_type = 'track' AND recording_id IN (...)` — ignoring `album_edition_id` and `track_id`. When a library has two editions of a release group (e.g., standard + deluxe) or a reprise track sharing a `recording_id`, manually importing onto Edition B moves Edition A's `TrackFiles` row to `UnmappedFiles` and then unlinks Edition A's file from disk in `finishReplacement` (`line 461`, which also lacks an inode `isSameFile` guard and runs `fs.unlinkSync` inside `withSqliteWriteGate`).
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/MediaFiles/UpgradeMediaFileService.cs:42-77` (retires only `TrackFile`s bound to the exact `localTrack.Tracks` being imported).
- **Proposed fix:** Scope `stepAsideExistingFiles` and `finishReplacement` to `album_edition_id` + `track_id` (matching `release-track-replacement.ts:152`), check `isSameFile` before unlinking, and move `fs.unlinkSync` outside `withSqliteWriteGate`.

### F-40 [P1] AcoustID rate-limit checks wrong error code (`5` vs `14`), lacks a score threshold, and spawns `fpcalc` with no timeout
- **Where:** `api/src/services/mediafiles/fingerprint.ts:293-336, 449-469`; `api/src/services/mediafiles/acoustid-identification-service.ts:118-165, 294-342`
- **What goes wrong & when:** (1) `fingerprint.ts:454` checks `response.data?.error?.code === 5` (`Internal`) instead of `14` (`TooManyRequests`), so AcoustID JSON rate-limit errors are never retried, and `backoffMs` sleeps outside `scheduleAcoustIdRequest`. (2) `acoustid-identification-service.ts:118-156` has no minimum score threshold and does not sort by score descending, so low-score garbage hits return `"matched"` and falsely reject valid files as `"mismatch"`. (3) `generateFingerprint` spawns `fpcalc` without a timeout (can hang forever on corrupt files) and rejects exit code `3` (minor decode warning with valid fingerprint).
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/Parser/FingerprintingService.cs:37, 293-315, 445, 465-486` (`TooManyRequests = 14`, `x.Score > threshold`, `_fingerprintingTimeout = 10000`); `.ref_picard/picard/acoustid/__init__.py:48-61` (`FPCALC_TIMEOUT = 120.0`, `FpcalcExit.DECODING_ERROR = 3`).
- **Proposed fix:** Check `error.code === 14` (pushing backoff into the scheduler), require a minimum AcoustID score (e.g., `>= 0.5`) sorted descending, add a timeout + kill to `generateFingerprint`, and accept exit code `3` when valid `FINGERPRINT=` output is present.

### F-41 [P2] Unicode NFC/NFD path mismatch in library scan & path utils re-flags accented tracked files as unmapped/duplicate
- **Where:** `api/src/services/mediafiles/path-utils.ts:177-189`; `api/src/services/mediafiles/library-scan.ts:356-370, 1160-1180, 1386-1391`; `api/src/services/mediafiles/unmapped-files.ts:1210-1217, 1308-1319`
- **What goes wrong & when:** `ExistingPathTracker`, `normalizeResolvedPath`, `linkedLibraryPathExists`, and `clearUnmappedFilesForKnownPaths` compare raw UTF-16 code units. On macOS APFS/HFS+ or SMB/NAS mounts returning NFD filenames when DB rows store NFC, `existingPaths.has(resolved)` returns `false`, re-indexing tracked accented files as `UnmappedFiles` or `ExtraFiles` (`duplicate`).
- **Reference:** `.ref_immich/server/src/services/integrity.service.ts:291-315` (queries `[path, NFC, NFD]` and compares in NFC); `.ref_jellyfin/MediaBrowser.Providers/Playlists/PlaylistItemsProvider.cs:235`.
- **Proposed fix:** Normalize path keys to NFC in `ExistingPathTracker`, `normalizeComparablePath`, and `normalizeResolvedPath`, and match both NFC and NFD spellings in `linkedLibraryPathExists` / `clearUnmappedFilesForKnownPaths`.

### F-42 [P2] Multi-disc, track-number, and Various Artists scoring bugs in `IdentificationService`
- **Where:** `api/src/services/mediafiles/identification-service.ts:70-92, 103-116, 122-129, 285-305`
- **What goes wrong & when:** (1) `extractTrackNumber` scans `detected_track` (title) before `filename` (e.g., `"7 Rings"` → track 7) and parses `1-01 - Song.flac` as track `1` (the disc number). (2) `isTrackNumberMatch` has no disc/medium check. (3) `getAlbumScore` uses `artistCandidates[0]` (no `albumartist`), giving near-0 artist score on Various Artists compilations. (4) `identifyUnmappedFiles` only evaluates the single edition with the largest track count, mis-scoring standard editions when a multi-disc deluxe exists.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/MediaFiles/TrackImport/Identification/DistanceCalculator.cs:79-85` & `IdentificationService.cs`; `.ref_kodi/xbmc/music/infoscanner/MusicInfoScanner.cpp:765-805`.
- **Proposed fix:** Pass `track_number`, `disc_number`, and `album_artist` on `IdentifiableFile` (or migrate callers to `lidarr-distance.ts`), parse `disc-track` before bare leading numbers, and score all candidate editions of a release group.

### F-43 [P2] `readIdentityTags` drops `country`/`label`/`disambiguation`; `video-match.ts` hard-rejects `lengthMs === 0` and ignores ISRC/date conflicts when duration is missing
- **Where:** `api/src/services/mediafiles/unmapped-files.ts:1221-1244` vs `api/src/services/mediafiles/folder-auto-import-plan.ts:282-286`; `api/src/services/music/video-match.ts:397-409, 422-436`
- **What goes wrong & when:** (1) `readIdentityTags` omits `releasecountry`, `label`, `originalyear`, and `musicbrainz_albumcomment`, so auto-import edition tie-breaking by country/label never works. (2) `video-match.ts:397` treats `lengthMs === 0` (unknown duration) as a known 0ms duration (`duration-hard-reject`), while `line 433` accepts `durationMissing && titleScore >= 0.9` even with conflicting non-empty ISRCs.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/MediaFiles/TrackImport/Identification/DistanceCalculator.cs:45, 117-166`.
- **Proposed fix:** Populate `RELEASECOUNTRY`, `LABEL`, `ORIGINALYEAR`, and `MUSICBRAINZ_ALBUMCOMMENT` in `readIdentityTags`; in `video-match.ts`, treat `<= 0` or non-finite `lengthMs` as `null` and veto conflicting ISRCs.

### F-44 [P3] `UnmappedFileRepository.findByDirectory` has unescaped `LIKE` wildcards and missing `/` directory boundary
- **Where:** `api/src/repositories/mediafiles/UnmappedFileRepository.ts:67-88`
- **What goes wrong & when:** `WHERE ${comparableRelativePath} LIKE ? || '%'` neither escapes `%`/`_` nor appends `/`, so `Artist/Album` over-matches `Artist/Album (Deluxe)/01.flac` and paths with `_`/`%`. (Currently unused.)
- **Reference:** Discogenius's own `api/src/services/mediafiles/unmapped-files.ts:1013` (escapes `[\\%_]` and post-filters `path.dirname`).
- **Proposed fix:** Remove the dead method or escape `[\\%_]` with `ESCAPE '\\'` and enforce a `/` boundary.

---

## 7. DB Writes & Concurrency

### F-45 [P1] `TrackLibraryIndex` is permanently stale after first rebuild, and `rebuildGated()` serves empty/partial results while `isReady()` stays `true`
- **Where:** `api/src/database/schema/projections.ts:82-92`; `api/src/services/music/track-library-index-service.ts:80-89, 104-127`; `api/src/services/music/track-query-service.ts:871-879, 962`; `api/src/services/commands/scheduler-maintenance-handlers.ts:242-255`
- **What goes wrong & when:** (1) `syncTrackLibraryProjectionInvalidationTriggers` dropped all `trg_track_library_invalidate_*` / `trg_track_library_dirty_*` triggers. Once the first rebuild writes `TrackLibraryProjectionState.row_count > 0`, `isReady()` stays `true` and `needsRebuild()` stays `false` forever — yet `track-query-service.ts:962` still routes every `/api/tracks?monitored=true` list and count through `TrackLibraryIndex`, serving permanently frozen data across subsequent monitor/unmonitor and download changes. (2) In `rebuildGated()`, `DELETE FROM TrackLibraryIndex` commits in its own gate (`lines 108-110`) without clearing `TrackLibraryProjectionState`, followed by chunked inserts across separate gates; concurrent readers see empty/partial rows while `isReady()` is `true`, and a mid-loop crash leaves the table permanently truncated.
- **Reference:** `.ref_aurral/backend/config/library-revision.ts:27-86` (triggers bump revision on every write); `.ref_lidarr/src/NzbDrone.Core/Datastore/BasicRepository.cs` (queries indexed source tables directly).
- **Proposed fix:** Stop reading `TrackLibraryIndex` in `track-query-service.ts` (matching `AlbumLibraryIndexService` and `projections.ts:44-50`) and remove the obsolete projection, or restore invalidation and clear `TrackLibraryProjectionState` atomically with `DELETE FROM TrackLibraryIndex`.

### F-46 [P1] `LibraryStatsQueryService.computeSnapshotSync()` acquires the SQLite WRITE mutex on the HTTP main thread for a read-only query
- **Where:** `api/src/services/music/library-stats-query-service.ts:40-52`; `api/src/database.ts:264-280`; `api/src/database/sqlite-write-mutex.ts:873-880`
- **What goes wrong & when:** `computeSnapshotSync()` wraps `readLibraryStats(db)` in `db.transaction(...).deferred()`. `database.ts:264-280` wraps *every* `db.transaction()` mode (including `.deferred()`) in `withSqliteWriteMutexSync`, which on `isMainThread` calls non-blocking `tryAcquireSqliteWriteMutex` and throws `SQLITE_BUSY` immediately if any worker holds the write mutex. Thus `GET /api/stats` fails with HTTP 500 during any worker write on cold cache, and when free, blocks all worker commits for the duration of a read-only stats scan.
- **Reference:** `.ref_jellyfin/src/Jellyfin.Database/Jellyfin.Database.Providers.Sqlite/SqliteDatabaseProvider.cs:67-95` (WAL readers never take a write lock); `.ref_aurral/backend/config/db-sqlite.ts:48-50`.
- **Proposed fix:** Add a read-only transaction helper (e.g., `db.readTransaction()` delegating to `instance.transaction(fn).deferred()` without `withSqliteWriteMutexSync`) and use it in `computeSnapshotSync()`.

### F-47 [P1] `deleteArtistFromLibrary(..., { deleteFiles: true })` passes `identity.mbid` (UUID) to `deleteArtistLibraryFiles()` which queries `ArtistMetadata.id` (INTEGER PK)
- **Where:** `api/src/services/music/artist-delete-service.ts:46-52, 69-73`; `api/src/services/mediafiles/library-file-delete-service.ts:244-254`; `api/src/database/schema/catalog.ts:132`; `api/src/database.ts:954-975`
- **What goes wrong & when:** `deleteArtistFromLibrary` calls `deleteArtistLibraryFiles(identity.mbid, ...)` passing the UUID string, while `deleteArtistLibraryFiles` runs `SELECT id FROM ArtistMetadata WHERE id = ?` against the `INTEGER PRIMARY KEY`. Every `DELETE /api/v1/artists/:artistId?deleteFiles=true` call fails with HTTP 404 `"Artist not found"` before deleting any files or DB rows. Additionally, `artist-delete-service.ts:70` runs `DELETE FROM UnmappedFiles WHERE artist_metadata_id = ?` with `identity.mbid` against a table that has no `artist_metadata_id` column (silently swallowed).
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/Music/Services/ArtistService.cs:81-87` (consistently passes integer `artistId`).
- **Proposed fix:** Pass `String(identity.id)` (or resolve both integer `id` and `mbid` in `deleteArtistLibraryFiles`), and remove/fix the broken `UnmappedFiles` delete statement.

### F-48 [P2] Unbounded synchronous filesystem I/O (`fs.rmSync`, `removeEmptyParents`) and N auto-commit `DELETE`s inside `withSqliteWriteGate` on the main HTTP thread
- **Where:** `api/src/routes/v1/artist.ts:565, 591`; `api/src/routes/v1/album.ts:394`; `api/src/routes/v1/track.ts:107`; `api/src/routes/v1/trackfile.ts:27`; `api/src/routes/v1/video.ts:147`; `api/src/services/mediafiles/library-file-delete-service.ts:99-165`
- **What goes wrong & when:** Deleting files holds the process-wide SQLite write mutex on the main HTTP event loop across synchronous `fs.existsSync` / `fs.rmSync` / `removeEmptyParents` for every track + extra file plus N individual auto-commit `DELETE` statements, stalling all HTTP/SSE requests and starving worker threads past their 15s mutex timeout (`SQLITE_BUSY`).
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/Music/Services/ArtistService.cs:81-87` (commits DB delete first, deletes on disk outside DB locks); `.ref_qbittorrent/src/base/bittorrent/dbresumedatastorage.cpp:230-280`.
- **Proposed fix:** Query candidate rows, perform disk deletion outside the write gate (or in a background command for artist-scale deletes), then delete DB rows in one short `withSqliteWriteGate(() => db.transaction(...))`.

### F-49 [P2] `curation.listener.ts` executes ungated synchronous DB writes on the main thread inside `appEvents` listeners
- **Where:** `api/src/services/music/curation.listener.ts:55-88, 92-129, 135-154`
- **What goes wrong & when:** Worker events bridged to main-thread `appEvents` synchronously call `CommandQueueManager.push()` / `queueDownloadMissingPass()`. If any worker holds the SQLite write mutex when the event fires, `tryAcquireSqliteWriteMutex` on `isMainThread` throws an uncaught `SQLITE_BUSY`, silently dropping the chained `RescanFolders` / `CurateArtist` / `DownloadMissing` command.
- **Reference:** `.ref_lidarr/src/NzbDrone.Core/Datastore/ConnectionStringFactory.cs:67`; `.ref_immich/server/src/repositories/database.repository.ts:62`.
- **Proposed fix:** Wrap each listener's enqueue call in `void withSqliteWriteGate(() => ..., "listener:curation").catch(...)`.

### F-50 [P2] Non-transactional multi-statement writes inside `withSqliteWriteGate` & pre-commit in-memory side effects
- **Where:** `api/src/services/music/refresh-artist-service.ts:485-516`; `api/src/services/music/refresh-album-service.ts:1165-1197`; `api/src/services/commands/command-queue-manager.ts:1060-1067`
- **What goes wrong & when:** `refresh-artist-service.ts:485-516` and `refresh-album-service.ts:1165-1197` (whose comment claims atomicity) execute multiple `UPDATE`/ingest writes as separate autocommit statements without `db.transaction`, leaving partial DB state on mid-sequence error. `continueOwnedCommand` (`command-queue-manager.ts:1060-1067`) clears `commandOverlays`/`commandUpdateBuffer` and emits `AppEvent.COMMAND_UPDATED` *inside* `db.transaction` before commit.
- **Reference:** `.ref_kodi/xbmc/dbwrappers/sqlitedataset.cpp`; `.ref_lidarr/src/NzbDrone.Core/Music/Services/ArtistService.cs:81-87`.
- **Proposed fix:** Wrap the multi-statement refresh blocks in `db.transaction(...)()`, and move overlay clearing + `appEvents.emit` outside `db.transaction(...)()` in `continueOwnedCommand`.

### F-51 [P3] TOCTOU race in `pruneUnreferencedCatalog()` across write-gate yields
- **Where:** `api/src/services/catalog/catalog-pruning-service.ts:264, 344, 418, 464`
- **What goes wrong & when:** `sidecarRgMbids`, `sidecarReleaseMbids`, `queueRefs`, and `sidecarArtistIds` are snapshotted once before each stage's `while` loop, which yields between write-gated batches. The inside-gate `DELETE` queries in Stages 2–5 do not re-check `MetadataFiles`/`ExtraFiles`/`LyricFiles` or `DownloadQueue`, so a concurrent import or standalone download enqueue can have its newly referenced catalog row pruned.
- **Reference:** `.ref_aurral/backend/config/db-sqlite.ts:48-50` (enforces invariants inside `BEGIN IMMEDIATE` transactions).
- **Proposed fix:** Re-verify sidecar and `DownloadQueue` `NOT EXISTS` predicates inside the write-gated `DELETE` statements.
