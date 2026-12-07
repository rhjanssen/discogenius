# Session Handoff

- **Branch**: `agent/issue-235` (PR 1 of #235: slow endpoints and DB hot spots), on `main` 735a9d9d (2.30.3).
- **Sibling PRs for #235 (separate branches)**: #240 `agent/issue-235-lossless-albums` (PR 2, ConvertLossless per album), #237 `agent/issue-235-dedup-review` (PR 4, docs), #238 `agent/issue-235-handover-docs` (PR 5, docs).
- **Done (PR 1)**, measured on a synthetic DB (release-hardening generator, 4,000 artists, amplified to 171,826 TrackFiles and 1,281,300 Tracks, 54k commands; SSD, warm cache):
  - `GET /api/v1/track` (default, no filter): candidate page 1,862 → 766 ms, total 2,030 → 353 ms. Changes: unmonitored branch is driven from Albums (artist check per album, not per track) and is joined with UNION ALL (it is disjoint by album); the file branch is driven from LibraryAlbums (no TrackFiles scan); the candidate set is the outer loop; an unfiltered total counts the candidate CTE.
  - Matcher replay priority list (`loadPriorityReleaseIds`): 49,972 → 90 ms on the 172k-file DB with identical ids (2,480). It was a 51 s main-thread read at startup.
  - Unmatched artists (`countUnmatched` / `listUnmatched`): new `idx_provider_items_entity_title`; it scanned all ProviderItems.
  - Write batcher: at most 100 writes per writer grant (`batch:lyrics:index-sidecar` held 108 s in production).
  - `GET /api/v1/queue/details` deleted: no app caller (only stale e2e mocks); the UI pages through `GET /api/v1/queue`.
  - `hot-query-plans.test.ts` now covers track list, unmatched artists and matcher replay, and fails on automatic indexes over real tables. Each new check fails without its fix.
- **Checked, no change**: failed-command counts (`countJobsByTypesAndStatuses`, `getStats`, `getQueueStats`) all use covering command indexes (1–26 ms over 54k commands); the 27–88 s ones were the health queries fixed in #234.
- **Not done (PR 1 leftovers)**: `download:schedule` / `handoff:download:schedule`, `handoff:import:file-record`, `statistics:projection-batch`, `metadata-backfill:file` holds not re-measured (need production `[SQLITE-WRITE]` logs on 2.30.3+ or a DB with a real download wait queue). The track list still materializes every candidate per page (about 1.1 s at 1.28M tracks); a read model for the all/unmonitored scope would make it O(page).
- **Not started**: PR 3 (dead/duplicate code cleanup). Leads from the docs PRs: `lockedEditionIds` never filled and two unused `replaceAutomaticCuration` options (#237), `artist-coverage-optimizer.ts` used only by tests, stale docs listed in #238.
- **Live-verified**: not live-verified (cloud runner, no LAN, no production DB clone).
- **Open questions for PO**: re-measure `/api/v1/track` and `[SQLITE-WRITE]` holders on Primula after deploying this branch; confirm nothing external still calls `/api/v1/queue/details`.
