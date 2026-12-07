# Session Handoff

- **Issue**: #235 (2.30.x → 3.0 prep + 2.30.5 prod stranded import handoff bug fix), synced with `main` (`46574b44`, release 2.30.5).
- **Branch**: `agent/issue-235`
- **Done in this session** (PR for 2.30.5 prod bug from #235 comment 7491964169):
  - Refreshed `last_progress_at` (and `heartbeat_at`/`updated_at`) in `CommandQueueManager.claimImportForExecution` and `DownloadProcessor.takeoverImportHandoff` (and `reparkUntouchedImport`) so freshly adopted/claimed old import handoffs are not immediately killed by the watchdog.
  - Added `IMPORT_REPARK_MAX_ATTEMPTS` (default `3`) and `reparkCount` on `DurableImportHandoff`; `recoverInterruptedDownloadAttempts` now also catches rows claimed (`progress_phase = 'importing'`) before `executionStartedAt` was written, clears `libraryMutationStartedAt` on repark, and fails cleanly (`status = 'failed'`, `downloadState.state = 'importFailed'`, visible error reason + `queueImportTagRepair`) once the cap is reached.
  - Guarded `dispatchReadyImports` so if `dispatchImportPhase` throws or exits without registering `activeImports`, `releaseStuckImportReservation` immediately releases the claim; preserved `readyAt`/`reparkCount` when `dispatchImportPhase` writes `executionStartedAt`.
  - Fixed operator-safe cancellation during recovery: `DownloadProcessorWorkerProxy.cancelJob` cancels directly in SQLite when no worker thread is running (recovery backoff / pre-init) and rejects with 503 while a worker is still terminating instead of silently no-oping; `DELETE /api/v1/queue/:id` returns honest 503/202 responses instead of deleting the wait row on failed/incomplete cancel; `DELETE /api/v1/command/:id` routes download/import commands through `downloadProcessor.cancelJob`.
  - Bounded import yielding: `hasPendingImportHandoff` and `hasAgedImportHandoff` require a live lease (and use `idx_commands_status_name_started`), and `yieldToPendingImports` caps waiting at `IMPORT_YIELD_MAX_WAIT_MS` (30 s) so maintenance is never starved indefinitely.
  - Added `INDEXED BY idx_track_files_lossless_source` / `idx_track_files_flac_level8_pending` to `countLosslessSourceFiles`, `countUncheckedFlacFiles`, and `pendingFilesByAlbum`.
  - Added 8 regression tests across `download-processor-liveness.test.ts`, `tasks-activity-split.test.ts`, and `lossless-flac-replaygain.test.ts`.
  - Verified with full `yarn ci` (exit 0; 2,929 API tests: 2,926 passed, 0 failed, 3 skipped, 0 retried; lint/typecheck/build green).
- **Previously merged PRs for #235**: #237 (PR 4), #238 (PR 5), #239 (PR 1), #240 (PR 2), #241 (PR 3).
- **Open PRs awaiting review**: #242 (`agent/issue-235-dedup-target-model`), #243 (`agent/issue-235-handover-3.0-options`), plus this PR from `agent/issue-235`.
- **Not done / needs live data or PO decision**:
  - Re-measuring `[SQLITE-WRITE]` holders on 2.30.5+ production logs.
  - Deploying this fix to recover `#48821` on Primula without manual DB edits.
- **Live-verified**: not live-verified (cloud runner, no LAN, no production DB clone).
