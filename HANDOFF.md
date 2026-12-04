# Session Handoff

- **Branch**: `agent/issue-188`, from `main` (`fc3558cd`, after release 2.28.3). Issue #188.
- **Done**:
  - Already on `main` since 2.28.0 (`007393b7`): a busy artwork-recovery DELETE is skipped quietly by `ArtworkMutationJournal.recoverPending`, and `tryShortSqliteWrite` waits about 6.35 s (not 775 ms).
  - This branch: a busy DELETE while retiring a set-aside artwork intent (`replaceSetAside`) is no longer reported as `replacement: database is locked while settling artwork recovery`. The row stays and the next pass retires it.
  - SQLITE_BUSY on a retry-safe command (DownloadMissing, refreshes, scans) is now requeued after 5 s without spending an execution attempt, so it is never poisoned. The queue shows "Waiting for the database to be free". This replaces the `recoverOwnedCommand(maxAttempts: 8)` path. Rename/retag/move still fail on busy (no replay of file mutations).
- **Half-done**: none.
- **Verification**: full `yarn ci` exit 0 (API 2893 tests: 2890 pass, 0 fail, 3 skipped; app 221 pass). New tests fail without the fix: `a scheduled DownloadMissing pass waits out SQLITE_BUSY without spending attempts, then completes` and `retiring a set-aside entry while SQLite is busy defers quietly and settles on the next pass`.
- **Live-verified**: not live-verified (cloud runner has no LAN access).
- **Open questions for PO**: a retry-safe command that keeps hitting SQLITE_BUSY now waits indefinitely (5 s between tries) instead of failing. Watch for a command stuck on "Waiting for the database to be free" during the live refresh + import window.
