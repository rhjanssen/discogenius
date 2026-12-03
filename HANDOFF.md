# Session Handoff

- **Branch**: `agent/issue-197`, from `main` (`0111ca35`, v2.28.1).
- **Done**: Issue #197 (reduced scope per the owner's comment). Added `docs/design-review/2026-12-code-review-claude.md` (266 lines): deletion candidates D1–D13 (about 6k LOC), refactor candidates in 7 areas with Lidarr/Picard/Tidarr/Fluent citations, checks of the claims PR #199 marked "not verified", test-coverage gaps, and 5 first steps. Docs-only; no code, schema, config or tests changed.
- **Half-done**: none.
- **Verification**: headline claims re-checked by hand on `0111ca35`. ArtistStatistics recompute ×5 (`artist-pipeline-service.ts`), MatchArtistProviders has no enqueuer, AlbumLibraryIndex is never read, 6 dead React modules have 0 importers, 12 `migrate*` calls in `initDatabase()`, and 5 `new Worker` sites. `EXPLAIN QUERY PLAN` on the scan's `UnmappedFiles` delete returns `SCAN UnmappedFiles`. `yarn ci` not run (docs-only, per the issue).
- **Live-verified**: not live-verified (cloud runner, no LAN).
- **Open questions for PO**: (1) Delete `ArtistTopTracks` now (provider-popularity feature) or keep it until Phase 4? (2) Shrink the UltraBlur/glass layer to the hero backdrop only? (3) Accept the proposal to run the pure deletions D1–D13 before #199 item 1.2?
