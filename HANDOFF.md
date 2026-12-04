# Session Handoff

- **Branch**: `agent/issue-208` (issue #208, Phase 1.1 measurements), from `main` `ea72181a`. Gemini's WIP commit `9c13c3e4` was reworked by Claude Code.
- **Done**:
  - One `PhaseTimer` (`api/src/services/commands/phase-timer.ts`) times scan, refresh and download phases. Commands store `payload.phaseTimings`, and `GET /api/v1/command` returns it as `phaseTimings`. Scan timings survive continuations, including root-inventory slices. The old `[DOWNLOAD-TIMING]` log line is gone.
  - The write mutex records per-label grants, hold and wait (`runtime.commands.sqliteWriteLock.byLabel` in `/api/v1/system/status`). Raw-SQL labels collapse to `sql:<VERB> <Table>`. There are 512 slots, the last one is `<other>`.
  - `hot-query-plans.test.ts` captures the SQL that 6 hot paths really prepare (scan, stats, tags/credits, curation, download-missing, queue; 83 statements) and EXPLAINs it. It lists 6 full scans that exist today in `KNOWN_FULL_SCANS`.
  - Gemini's `api/scripts/measure-phase1.ts` was deleted. The read-back commands are in `docs/HEALTH_DIAGNOSTICS.md` ("Performance measurements").
- **Half-done**: none.
- **Live-verified**: not live-verified (cloud runner, no LAN). A LAN agent should run a Bastille + Bakermat refresh, a full scan and one download, then collect the numbers with the curl/jq and `docker exec` commands in `docs/HEALTH_DIAGNOSTICS.md`.
- **Open questions for PO**: the full scans found here belong to 1.2, not this issue. The top one is that the active schema has no `TrackFiles(artist_metadata_id)` index, so a per-artist scan reads every file row three times. Which of them go into 1.2?
