# Session Handoff

- **Branch**: `agent/issue-230`, from `main` (`281e1104`, release 2.29.1). Issue #230 (2.30 umbrella).
- **Done (PR 1 of `docs/plans/2.30.md`)**:
  - `docs/plans/2.30.md`: current-state map, reference findings with paths, target design, delete/merge list, UI placement and a 9-PR sequence.
  - Writer-mutex convoy (`database/sqlite-write-mutex.ts`):
    - A free mutex whose oldest ticket does not claim it within 50 ms is open to any waiter. The skipped waiter keeps its ticket.
    - `command:heartbeat` and `download:heartbeat` are granted before ordinary writers.
    - Time spent waiting on a stalled head is logged as `handoff:<label>` instead of `unknown`.
  - `database/write-batcher.ts` (`queueBatchedWrite`): media-cover selection, fallback and video-source writes, plus lyric sidecar index/remove, commit together under one writer grant. Each write runs in a savepoint.
  - Import write sections (`import:media-commit`, `import:file-record`) get the file size and mtime from `readLibraryFileStat` before the gate, instead of `fs.statSync` inside it.
  - `CheckUpgrades` is no longer global disk work, so an aged import handoff no longer refuses it.
  - `/api/health` and System status share one 10 s diagnostics snapshot. The statistics check uses EXISTS probes instead of COUNT/MAX scans. The unmatched-artist list is cached for 10 s and dropped after a manual match or ignore.
- **Half-done / next run**:
  - Plan PR 2: make `fileStat` required for the remaining `upsertLibraryFile` callers, and gate only the scheduler's enqueue.
  - `/api/v1/track` (already paginated, limit ≤200; needs a query plan check on the live DB) and `/queue/details` (already cached and capped at 5000 rows; the unfiltered call should be paged or refused).
  - Then #227, the lossless-storage setting, #229, and the spatial/video routing investigation.
- **Live-verified**: not live-verified. The cloud runner has no LAN. After deploy, compare the `[SQLITE-WRITE]` waits and `handoff:` holders with the 6 Dec numbers (median 9.5 s, 338 `unknown`).
- **Open questions for PO**: none blocking. Plan section 3.6 states the lyrics assumption: when neither the file nor the DB has lyrics after a refresh, the recording has none.
