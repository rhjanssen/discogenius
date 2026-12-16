# Session Handoff

- **Issue**: #254 (S1: fast UI reads: stats, queue, queue/details, provider, artist, system/status, track under 300 ms).
- **Branch**: `agent/issue-254` (based on `main` `211743a7`).
- **Done in this session**:
  - Added O(1) trigger-maintained `LibraryFileCounters` (`file_count`, `total_size_bytes`) and additive read-path indexes in `api/src/database.ts`: `idx_track_files_artist_metadata`, `idx_tracks_edition_recording`, `idx_tracks_title`, `idx_albums_release_date`, `idx_download_queue_unclaimed_provider`, `idx_commands_download_history`, and partial recovery-error indexes on `FileMutationJournal`, `LibraryCleanupJournal`, and `ArtworkMutationJournal`.
  - Optimized `GET /api/v1/stats` (`library-stats-reader.ts`, `library-stats-query-service.ts`) to use `LibraryFileCounters`, covering indexes, and a single-pass missing-audio count; deleted `api/src/services/music/library-stats-worker.ts`.
  - Optimized `GET /api/v1/queue` (`download-queue-reader.ts`, `download-queue-query-service.ts`) by splitting unclaimed vs queued indexed paths and removing `MATERIALIZED` CTEs; deleted `api/src/services/download/download-queue-read-worker.ts` and dead `WAIT_QUEUE_PAGE_SQL`/`countActiveWaitRows`.
  - Optimized `GET /api/v1/queue/history` (`download-queue-query-service.ts`) with `idx_commands_download_history` (handling both ISO `T` and space-delimited timestamps), narrowed status predicates for outcome filters, and single-query batch row fetch.
  - Noted `GET /api/v1/queue/details` was already removed prior to S1 (`CHANGELOG.md`).
  - Optimized `GET /api/v1/provider` (`api/src/routes/providers.ts`) with a 30 s stale-while-revalidate auth-status cache and a 150 ms remote probe budget that falls back to local state while warming the cache in the background.
  - Optimized `GET /api/v1/artist` (`artist-query-service.ts`, `artist-statistics-service.ts`) to drive from `LibraryArtists` instead of scanning `ArtistMetadata` and eliminated the `OR CAST(metadata.id AS TEXT)` full scan in `ArtistStatisticsService.getStatisticsMap`.
  - Optimized `GET /api/v1/system/status` (`health.ts`) by replacing `supersededAlbumFailuresCte` (`MATERIALIZED` + `AUTOMATIC COVERING INDEX`) with short-circuiting `findSupersededAlbumFailureIds` and adding partial journal indexes.
  - Optimized `GET /api/v1/track` (`track-query-service.ts`) by removing all `WITH candidate_track_ids AS MATERIALIZED` CTEs, driving default `releaseDate` paging via `idx_albums_release_date`, and reading unfiltered counts from `TrackLibraryProjectionState` / covering indexes.
  - Added deterministic seeded scale generator (`api/src/test-support/scale-fixture.ts`), regression tests (`api/src/routes/fast-ui-reads.test.ts`), and expanded `api/src/database/hot-query-plans.test.ts` (14/14 passing, covering all S1 paths and asserting zero `MATERIALIZE` on `track list` and `download queue`).
  - Verified all endpoints < 300 ms p95 cold/uncached on the 168k-TrackFiles / 50k-commands seeded fixture and ran full `yarn ci` (exit 0; API: 2,936 tests — 2,933 passed, 0 failed, 3 skipped; App: 59 files, 221 passed; lint/typecheck/build green).
- **Not done / open questions**:
  - None for #254. Production remains stopped per `docs/roadmap/2026-12-downtime-sprint.md` (no deploy).
- **Live-verified**: not live-verified (cloud runner, no LAN, no production DB clone).
