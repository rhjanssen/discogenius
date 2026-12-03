# Discogenius code review: deletion and refactor candidates (Claude, 2026-12)

Issue #197. Docs-only. This is the reduced scope the owner asked for: **top deletion and
refactor candidates**, building on the PO synthesis in PR #199
(`docs/design-review/2026-12-synthesis.md`) and the Gemini design review (#196). It does not
repeat their vision, IA or roadmap; it adds code evidence, checks the claims #199 marked
"not independently verified", and objects where the code disagrees.

- Base: `main` @ `0111ca35` (v2.28.1). Read-only; no code, schema, config or test changed.
- Method: seven areas reviewed against the source (DB/locks, commands/refresh, scan/import,
  tagging/rename, providers/downloads, API, frontend), each compared with `.ref_lidarr`,
  `.ref_picard`, `.ref_tidarr`, `.ref_fluentui`, `.ref_jellyfin`. Headline claims were
  re-checked by hand (marked ✔). Counts are `wc -l` / `rg` over non-test `.ts`/`.tsx` unless
  stated. Anything not traced in code is marked *assumption*.
- Not live-verified (cloud runner, no LAN, no provider tokens).

## Executive summary

1. **About 6k LOC (sum of the D1–D13 estimates in §2) can go before any feature work starts**, at low risk: dead commands, dead
   handlers, dead endpoints, dead React modules, an unread projection table, a second import
   scorer, a migration ladder that contradicts the clean-slate rule, and a test-only schema.
2. **The worst scan hot path is now confirmed with a query plan.** For every already-tracked
   file, `library-scan.ts:1328-1333` runs a `DELETE FROM UnmappedFiles … OR LOWER(file_path)=LOWER(?)`
   inside its own write gate. `EXPLAIN QUERY PLAN` gives `SCAN UnmappedFiles` (a full table scan) on
   **every** platform, because the `OR LOWER(..)` branch disables the UNIQUE index. ✔
3. **ArtistStatistics really is recomputed 5× per artist refresh**
   (`artist-pipeline-service.ts:85,164,224,258,292`). ✔ It should be recomputed once.
4. **Lidarr's "rescan only if something changed" rule is missing.** `refresh-policy.ts` gates the
   metadata fetch. When it says "fresh", the pipeline still runs match, scan, backfill, curation and
   download queueing (`artist-pipeline-service.ts:113-292`).
5. **Correction to #199 C2 / Gemini:** the SharedArrayBuffer lock fabric is *not* dead weight. The API
   runs 5 `new Worker` sites ✔ (command pool, download processor, queue query, stats, WAL). Retiring the
   atomics means retiring those workers first. The fabric can shrink (about 1,550 LOC, 5 write
   APIs), but not before the workers are decided.
6. **There are three local-file matchers and four Levenshteins.** `lidarr-distance.ts` (a faithful Lidarr
   port) should be the only scorer. `identification-service.ts` goes, and `library-scan-metadata-match.ts`
   reuses the Lidarr distance.
7. **The god files are the real maintainability cost:** `download-processor.ts` 4,216,
   `library-files.ts` 4,147, `audio-tag-service.ts` 3,987, `organizer.ts` 3,921,
   `command-queue-manager.ts` 2,372. Lidarr ships the same responsibilities in files of 200–500 lines.
8. **The provider contract leaks.** There are 35 provider-id branches in 17 files outside the adapters, and core
   imports adapter internals. `StreamingProvider` has 45 members, about 39 of them optional.
9. **Frontend:** a window-event bus duplicates TanStack Query invalidation, live updates arrive three
   ways (2 SSE streams + 15 s polling), and a custom DataGrid and "UltraBlur/glass" layer sit beside
   Fluent v9. All three should shrink before the IA rebuild in #199 1.11 starts.
10. **Verdict on rewrite vs incremental:** do incremental subtraction everywhere except two areas:
    `download-processor.ts` and the scan inner loop. Both are rewrite-sized, but each is a
    split along Lidarr's seams, not a new design.

## 1. Checks of what #199 marked "not independently verified"

| #199 claim | Result | Evidence |
|---|---|---|
| ArtistStatistics ×5 per refresh | **Confirmed** ✔ | `artist-pipeline-service.ts:85,164,224,258,292`, all reached for `monitoring-intake` (`artist-workflow.ts:84-91`). More from `curation-handlers.ts:138`, `library-handlers.ts:96,173`, `download-missing-command.ts:42`. |
| Serial tag writes | **Confirmed, but not the lock problem** | Apply loop is one file at a time (`audio-tag-service.ts:3745`, under `withMediaFileLock`). Preview runs in parallel (pLimit 8, `:344`). File facts are written afterwards in chunks of 100 (`:3878`), so no DB lock is held during file I/O. Roughly 3 opens per file (*assumption*, not profiled). |
| Lock fabric about 1,500 LOC | **Confirmed, about 1,550** | `disk-admission.ts` 784, `sqlite-write-mutex.ts` 483, `artwork-materialize-followup.ts` 122, `media-file-lock.ts` 92, `provider-request-state.ts` 70. Justified by worker threads (see summary 5). |
| Download parallelism | **Refined** | Global default 2 (`download-processor.ts:481`) ✔. There is also an implicit, non-configurable **one active job per provider** in the claim loop (`:2052-2071`). A per-provider limit is therefore a change to that loop, not a new setting on top of it. |
| `filter: known` / refresh-then-scan | **Rule absent** | Only the scan filter is downgraded (`artist-pipeline-service.ts:198`). Compare `.ref_lidarr/src/NzbDrone.Core/Music/Services/RefreshArtistService.cs:292-334` (`RescanArtists`: skip if automatic and `!infoUpdated`). |
| Table counts (C1) | **81 `CREATE TABLE`, 37 triggers, 169 indexes** | Counted with grep over the runtime schema files (`database.ts` + `database/schema/*.ts` minus `domain-baseline.ts`). Gemini's 85 was counted by executing `initDatabase()` and includes tables created by `migrate*`/`ensure*` helpers, so the two numbers are compatible. |

## 2. Delete first (no new code needed)

Each row is a pure subtraction. "Callers" means non-test references found with `rg -w`. Effort is S
and risk is low unless stated otherwise.

| # | Delete | Evidence | Approx LOC |
|---|---|---|---|
| D1 | `MatchArtistProviders` command: handler `refresh-handlers.ts:47-155`, `executors/match-artist-providers-command.ts`, `buildMatchArtistProvidersCommand` (`artist-workflow.ts:149`), registry/names/liveness/health entries, the non-inline listener branch `curation.listener.ts:54-88`, the `deferProviderMatching` option | No enqueuer anywhere ✔. The pipeline always matches inline (`artist-pipeline-service.ts:113`). The comment at `refresh-artist-service.ts:1421-1424` describes a path that no longer exists. | ~250 |
| D2 | `ReplanAcquisition` and `RefreshAlbum` commands | Only reachable through the generic `POST /queue/tasks`, which the app never calls. `acquisition-handlers.ts:4` says "Drain jobs left queued by 2.13.4" ✔, which is a migration shim. Clean slate means no leftover rows. | ~120 + UI switch cases `dashboardUtils.ts:135-246` |
| D3 | Scheduler dead code: `checkNow`, `queueCheckNow`, `downloadMissing` (`scheduler.ts:935-1023`), `executeArtistIntake` (`artist-pipeline-service.ts:44-53`), the `full-monitoring` workflow (identical phases to `monitoring-intake`, never produced) | No callers. | ~150 |
| D4 | `executors/` wrapper layer: 22 of 26 files are 9–14-line classes that only forward to `handleX` | Map command names straight to handlers in `command-context.ts:203`. Move `download-missing-command.ts` logic into a handler. | ~400 |
| D5 | **Migration ladder in `initDatabase()`**: 12 `migrate*()` helpers run on every boot (`database.ts:530-568`, ~796 LOC in 12 files), `ensureLibraryLookupIndexes` (`:577-629`), `ensureDownloadQueueSchema` (`:645-701`), `pruneStaleArtistIdCommandFailures` (`:704-714`), and the trigger-dropping sync in `projections.ts:32-91` | Contradicts "schema 41 is a clean start, no compatibility migrations" (AGENTS.md) and `version.ts:11` ("There is no migration ladder"). Fold every column/index into the `create*Schema()` functions and bump the version once. **M; risk: existing dev DBs need a reset, which is the documented policy.** | ~1,000 |
| D6 | `database/schema/domain-baseline.ts` | Runtime never imports it. Only 8 test files and a doc comment in `active-schema-fixture.ts` use it ✔. AGENTS.md already says tests against it prove nothing. Move those suites to `active-schema-fixture.ts`. **S-M.** | 841 + test churn |
| D7 | `AlbumLibraryIndex` + `AlbumLibraryProjectionState` + `album-library-index-service.ts`, health counters (`health.ts:798-801`), rebuild scheduling (`scheduler-maintenance-handlers.ts:226-241`, `server.ts:426`) | Every non-test reference is a write; nothing reads it ✔. | ~300 |
| D8 | `identification-service.ts` (and the `munkres-js`, `fast-levenshtein` deps) | A second, three-weight scorer (`:44-48`) that always scores against the largest edition (`:319-321`). Move its 3 callers (`unmapped-files.ts:526,592`, `import-matcher-service.ts:136`) onto `lidarr-distance.getBestRelease`. **M; risk M (manual-import ranking changes; run against fixtures).** | 391 (+ shrink `import-matcher-service` 208, `candidate-service` 196) |
| D9 | Dead API endpoints: `POST /unmapped/bulk-map` (a 410 stub ✔), `POST /queue/dedupe`, `POST /queue/tasks/add` alias, `GET /mediaFile/rename/dry-run`, `POST /mediaFile/rename/resolve-duplicates`, `POST /unmapped/unlink`, `POST /unmapped/canonical/acoustid` | 0 hits in `app/src` and `e2e`. `POST /queue/prune` and `/unmapped/auto-import` have server-side hits; check those first. | ~300 |
| D10 | Dead React modules: `ActivityIndicator`, `LockToggle`, `MonitorButton`, `useQueueDetails`, `monitoringUtils`, `useResponsiveTabsStyles`, `ReleaseSwitcher` (857, only its test imports it), `queueTabShared`, `dispatchOpenActivityQueue` and its listener | 0 non-test importers ✔ (first six checked by hand). | ~1,330 + tests |
| D11 | Dead or test-only exports | `runChunkedWrite`, `batchRun` (`database.ts:334,361`); `extractReleaseGroup`, `matchTrackForFile` (`import-matching-utils.ts`); `clearArtistTrackOffersCache`; `MULTI_VALUE_SET_TAG_KEYS`; `planTrackSetKey` (`acquisition-plan-optimizer.ts:649`) ✔; `formatQueueTimestamp`; `isMediaDownloaded`, `countDownloadedVideos`, `noteProviderAuthProbeSkipped`, `stopTokenRefreshInterval`, `mergeVideoFacts`; organizer pass-throughs `organizer.ts:924-941` | ~400 |
| D12 | `api/src/repositories/` (BaseRepository + one subclass with one consumer) and the half-finished `api/src/providers/` "phase 1" re-export layer | Real repositories live in `services/*-repository.ts`. Either finish the providers move or delete the layer; delete is smaller. | ~390 |
| D13 | Duplicated helpers: `normalizeBundledVideoTitle` / `loadBundledVideoTrackCandidates` copied in `album-organize.ts:9-35` and `video-organize.ts:9-35`; 4 Levenshteins (`lidarr-distance.ts:69`, `folder-auto-import-plan.ts:249`, `import-matching-utils.ts:83`, `fast-levenshtein`); 3 provider-id normalizers (`utils/source-provider.ts`, `provider-url-identity.ts`, `refresh-artist-match.ts:60`) | Keep one of each. | ~200 |

**Product decision needed (not auto-delete):** `ArtistTopTracks` + `artist-top-track-service.ts`
(284) rank by `ProviderItems.popularity`. That is a provider-only discovery feature, which AGENTS.md says
to drop unless the catalogue can drive it (ListenBrainz popularity could, in Phase 4). The UI is
`ArtistPage.tsx:658-1386`. Recommendation: delete now and re-source in Phase 4.

## 3. Refactor candidates by area

Format: **keep**, **subtract**, **target** (best reference), effort/risk, then **rewrite vs incremental**.

### 3.1 Database layer and locks
- **Keep:** the synchronous better-sqlite3 core. Keep the 6 typed-match validation triggers (`catalog.ts:572-689`,
  `library-v41.ts:358`), the FTS and barcode triggers, and the single runtime schema built from `create*Schema()` helpers.
- **Subtract:** D5, D6, D7, D11. Then cut the **12 MBID→integer-id backfill triggers** (`catalog.ts:24-117`,
  `files.ts:28-31`): each runs `UPDATE … SELECT id … WHERE mbid=` on every insert, only because rows carry
  both the MBID text and the integer FK. Writers should set the FK directly (M, risk: a missed writer leaves the FK NULL;
  guard with a `NOT NULL` once all writers are fixed).
- **Five write APIs → one.** The call counts are `withSqliteWriteGate` 207 ✔, `withDbWrite` 69 ✔, `withSqliteWriteMutexSync` 9,
  `runGatedChunkedWrite` 8 and `tryShortSqliteWrite` 5. `withDbWrite` skips the disk-admission ordering check that
  the gate performs (`database.ts:431-444`). The gate also does a dynamic `import()` on every call. Target: one async
  `write(label, fn)` plus one chunked variant (M, low-medium).
- **Event-loop blockers:** `retrySqliteBusySync` sleeps with `Atomics.wait` for up to 1,575 ms (`database.ts:92`), and so
  does `tryShortSqliteWrite` (`artwork-materialize-followup.ts:88`). Make both async (S). *Assumption:* which thread
  they run on was not traced.
- **Target:** Lidarr has no app-level mutex; it relies on WAL plus `BusyTimeout=1000`
  (`.ref_lidarr/src/NzbDrone.Core/Datastore/ConnectionStringFactory.cs:64-67`). Jellyfin's optional lock is one
  `ReaderWriterLockSlim` (`.ref_jellyfin/src/Jellyfin.Database/Jellyfin.Database.Implementations/Locking/PessimisticLockBehavior.cs`).
- **Rewrite vs incremental:** incremental. Agree with #199 C2 (measure first). A single-writer rewrite has to start
  by deciding the five worker threads, and the decision gate in #199 1.12 should list them explicitly.

### 3.2 Commands, scheduler, artist refresh chain
- **Keep:** the Lidarr-shaped queue: thread limit 3 (`command-executor.ts:45`, same as Lidarr
  `CommandExecutor.cs:14`) and the exclusive / type-exclusive / disk flags (`command-registry.ts:55-83`).
- **Subtract:** D1–D4. Fold `BulkRefreshArtist` → `RefreshMetadata` → N×`RefreshArtist` into one
  `RefreshArtist` that covers all artists when no id is given (Lidarr `RefreshArtistService.cs:401-450`) (M, low).
- **Target, refresh chain:** (a) recompute ArtistStatistics once, in a `finally` at the end of the pipeline (S); (b) adopt
  Lidarr's `RescanArtists` matrix: new artist → scan; automatic and unchanged → skip scan, backfill and
  curation; manual and unchanged → `filter: known`. If an offer change must still trigger curation, return an explicit
  `offersChanged` from matching rather than running everything (M, medium); (c) a monitoring cycle queues
  downloads per artist (`artist-pipeline-service.ts:287-292`) *and* in a terminal global pass
  (`scheduler.ts:479-541`). Keep only the terminal pass, as Lidarr does with one `MissingAlbumSearch` (M, medium;
  *assumption:* dedupe may already hide the duplicates).
- **Recurring timers outside the scheduler:** the token refresh, Deezer ARL probe and Apple hold probe
  (`token-refresh.ts:27`, `deezer-arl-health.ts:132`, `apple-music-auth.ts:1231`) can become scheduled tasks so
  they show up in System → Tasks (S-M, low).
- **Rewrite vs incremental:** incremental. The skeleton is right; the waste is in the pipeline steps.

### 3.3 Library scan and import identification
- **Keep:** `lidarr-distance.ts` + `folder-auto-import-plan.ts`, a tested port of Lidarr
  `MediaFiles/TrackImport/Identification/{DistanceCalculator,Distance}.cs`.
- **Subtract:** D8, D13, the per-file `UnmappedFiles` delete, and per-row gated UPDATEs in `updateChangedFiles`
  (`library-scan.ts:1809-1828`).
- **Target:** Lidarr `DiskScanService.cs:186` → `ImportDecisionMaker.cs:115`. It reads tags once per file,
  collects decisions per folder, then writes in batches (`AddMany` :212, `Update(list)` :239). Today a new file is
  opened 2–4 times (`mm.parseFile` at `library-scan.ts:1407`, `backfillMissingAudioFacts` :752 without `skipCovers`,
  `backfillCanonicalLinksFromTags` :819) plus 0–3 ffprobe spawns (`:1435,1448`, `audioUtils.ts:308,315`). The scan
  is serial per artist (`:440,922`) and per file (`:1320`). The rewrite: walk → bounded-parallel probe (pLimit, as the
  tag preview already does) → one set-based `DELETE FROM UnmappedFiles WHERE file_path IN (…)` → chunked commits
  (M-L, medium). Picard's single scoring module (`.ref_picard/picard/matching.py`: `compare_to_release` :247,
  `find_best_match_with_margin` :671) supports **one scorer with a best-match margin**. Make
  `library-scan-metadata-match.ts` (1,357) reuse the Lidarr per-track distance for its fuzzy step and keep the
  exact MBID/ISRC lookups.
- **Rewrite vs incremental:** **rewrite the scan inner loop** (it is about 500 lines of a 2,719-line file and has
  the worst per-file cost); handle the rest incrementally.

### 3.4 Tagging, rename, organize
- **Keep:** the write order TagLib → mutagen bridge, read-back verification, and DB writes after file I/O in chunks.
- **Subtract:** the ffmpeg-remux tag fallback, if TagLib plus mutagen cover every supported container (*assumption*;
  check the format matrix first). The duplicate `MULTI_VALUE_TAG_KEYS` (`media-tag-io.ts:119` vs
  `audio-tag-service.ts:691`, with different contents), which is a latent bug. Pass the tags `evaluateRow` already parsed into
  `compareEmbeddedAudioCover` instead of parsing again (`audioUtils.ts:916`).
- **Target:** one move primitive with sidecars, like Lidarr's `MediaFiles/TrackFileMovingService.cs`. Today rename
  (`rename-track-file-service.ts` 1,606, copy at :1442) and organize (`organizer.ts` 3,921,
  `moveFileBytes`/`moveFileCrossDevice` :1791-1818, `relocate*Sidecar` :1180,:1364) each move files their own way.
  Path computation is already shared (`computeExpectedPath`). Batch rename's per-id SELECT (`:680`). Bounded-parallel
  tag apply (pLimit 4) per artist folder, since the media-file lock already serializes per file (M, medium).
- **Rewrite vs incremental:** incremental, but `organizer.ts` deserves its own follow-up. Check whether
  `organizeDownload` (its only external entry) can go through `canonical-manual-import-service` (*assumption*,
  not traced). If it can, most of the 3,921 lines are deletable.

### 3.5 Providers, matching, downloads
- **Keep:** the download backend contract (`download-backend.ts:40-46`, as small as Lidarr's `IDownloadClient`),
  the direct `tiddl` route (agree with #199 A5), and the single provider track matcher (`provider-track-matcher.ts`, 460).
- **Subtract:** D11/D13 items, the copy-pasted organize helpers, and `acquisitionPlanKey` (computed for every plan and then
  overwritten by `resourceAcquisitionPlanKey`; *assumption:* no other reader).
- **Close the contract leak** (M, low-medium): 35 provider-id branches in 17 files outside the adapters, for example
  `refresh-album-service.ts:1036-1106`, `refresh-artist-service.ts:913,1744,1858,2088`, the hard-coded ranking in
  `video-offer-resolver.ts:161-171`, and `download-processor.ts:2635` (`!== 'tidal'`). Core also imports adapter internals
  (`download-processor.ts:103-105`, `download-failure-policy.ts:5`, `offer-availability.ts:4`). Replace these with capability
  hooks on the contract (`prepareForDownload`, `classifyDownloadError`, `concurrencyLimit`), then delete the branches.
- **tiddl per-job setup (S, low; #199 C6):** every job rewrites `config.toml` (`tiddl.ts:252`) and the token file
  (`tidal-auth.ts:318`) even when unchanged. Write them only when something changes. One spawn per id matches Tidarr
  (`.ref_tidarr/api/src/services/tiddl.ts:91`) and is fine.
- **Split `download-processor.ts` (L, high):** along Lidarr's seams: `Download/{DownloadService, CompletedDownloadService,
  FailedDownloadService, DownloadProcessingService}.cs` + `TrackedDownloads/`. Today one file holds the claim loop, fallback
  remapping (which overlaps `download-offer-fallback.ts`, 383 LOC; *assumption*, not diffed), progress maths,
  recovery and import slots. The per-provider limit (#199 1.5) belongs in the new claim module.
- **Matcher replay:** `matcher-replay-service.ts` (405) runs at every boot while the version is pinned at 5. Keep it
  (AGENTS.md requires replay semantics), but make the boot path a single cheap "any stale rows?" check.
- **Rewrite vs incremental:** **split the download processor** (rewrite-sized). Handle everything else incrementally.

### 3.6 API routes
- **Keep:** thin routes overall. Only `search.ts` holds real SQL (18 `.prepare`).
- **Subtract:** D9. Merge `status.ts` (34), `stats.ts` (18) and `system-status.ts` (144) into `/system/status`, and move the
  unmatched-artist matching out of it (`system-status.ts:37-61`). Pick one URL form: the client mixes `/v1/...` and
  unprefixed paths and strips `/v1` at `app/src/services/api.ts:173`.
- **Target:** move the 646-line `search.ts:104` handler into a search service. Move request resolution out of
  `queue.ts:111` (167 lines) and `playback.ts:203` (153). (M, medium.)

### 3.7 Frontend
- **Keep:** Fluent v9 + TanStack Query only (no other UI library in `app/package.json`), and the single API client.
- **Subtract first, then rebuild the IA (#199 1.11):**
  - D10.
  - The window-event bus `utils/appEvents.ts`: `dispatchActivityRefresh` has 73 refs, `dispatchLibraryUpdated` 59 and
    `dispatchMonitorStateChanged` 20, plus a module-level `optimisticMonitorState` Map. Replace with
    `invalidateQueries`/`setQueryData` per entity (M, medium).
  - Three live-update channels: SSE `/events`, SSE `/queue/progress-stream` and 15 s polling (`useQueue.ts:24`,
    `useActivityFeed.ts:31`, `useQueueHistoryFeed.ts:46`). Target one SSE stream that only invalidates queries;
    poll only while it is disconnected (M, medium).
  - The custom `components/DataGrid/DataGrid.tsx` (688) should become Fluent `DataGrid`/`Table`
    (`.ref_fluentui/packages/react-components/react-table/`). Keep virtualization where lists are large (M-L).
  - The `ultrablur/` (953 LOC) and glass styles (25 importers, 31 `backdropFilter`) conflict with "pure Fluent v9".
    Keep at most the artist/album hero backdrop. This is a visual change, so it is a PO decision.
  - `LoadingSkeletons.tsx` (1,369) should become composed Fluent `Skeleton` primitives (M, low).
- **Target IA:** agree with #199 C3. The code supports it. Navigation today is 4 header icons
  (`Layout.tsx:520-600`). Lidarr's sidebar (`.ref_lidarr/frontend/src/Components/Page/Sidebar/PageSidebar.js:24-117`) maps
  onto Fluent `NavDrawer`/`NavCategory`/`NavSubItem` (`.ref_fluentui/packages/react-components/react-nav/`). The Dashboard
  (`Dashboard.tsx`) splits into Activity (Queue 1,682 LOC, History), Library → Unmapped (ManualImport 1,184 + modal 910),
  System → Tasks (maintenance actions, through the existing `/api/v1/system/task`) and System → Status (stats).
- **Rewrite vs incremental:** **page-by-page rewrite** behind the new shell, after the subtractions above, so the
  new pages are built on query invalidation rather than the event bus. Pages over 1,700 LOC (`AlbumPage`, `ArtistPage`,
  `Library`, `Auth`, `QueueTab`) are split during their rewrite, not before.

## 4. Test coverage

- API: 329 test files, about 101k LOC against about 168k source LOC. 87 suites use the active-schema fixture; 8 still build on
  `domain-baseline.ts` (D6 moves them). The runner is serial (`--test-concurrency=1`, `api/scripts/run-tests.mjs:157`)
  and retries "clone flake" files in isolation (`:198-236`). Remove that retry once the worker-thread/IPC cause is
  understood, because a retry that hides flakes violates the "fix root causes" rule.
- Thin spots among the 30 largest files: `upgrader.ts` (1,406), `library-scan-metadata-match.ts` (1,357),
  `artist-query-service.ts` (1,533) and `postgres-musicbrainz-catalog-provider.ts` are named by only 1 test file each.
  `services/import-decision` has 1 test for 3 files, `media-servers` 1 for 4, `services/database` 0. (Counted with
  `rg -l <basename>` over `*.test.ts`. That shows a test exists, not that it covers behaviour.)
- Frontend: 56 unit test files. E2E is a Playwright **smoke** only on PRs (`pull-request.yml:73-107`: navigation + auth).
- **Gaps that block the plan:** (1) no performance-regression test. Add EXPLAIN-plan assertions for the scan and
  library hot queries (the `SCAN UnmappedFiles` finding above would have been caught). (2) No fixture-based
  ranking test that compares `identification-service` and `lidarr-distance` on the same inputs. Write it **before** D8
  so the switch is measured. (3) No refresh-pipeline test that asserts which steps run when nothing changed.

## 5. Where this review differs from #199 / #196

- **C2 (single-writer rewrite):** agree with "measure first". Add that the five `new Worker` sites are the precondition:
  the atomics exist because of them. Any "retire SharedArrayBuffer" step must first fold those workers back or
  replace them, which #196 did not account for.
- **C6:** agree. Note that a per-provider limit today is a hard-coded 1 in the claim loop, not a missing setting.
- **A6 / Phase 2 "unify matchers":** this can start in Phase 1 as deletion D8 (behind the ranking fixture test),
  because the surviving engine already exists and is tested.
- **A7:** confirmed missing; Lidarr's exact matrix is cited in 3.2.
- **Phase 1 order:** put D1–D7 and D9–D13 (pure deletions) **before** 1.2 hot-path fixes. They are low-risk and
  shrink the surface the fixes have to touch. D5 must land before the schema audit 1.8, otherwise the audit
  counts ladder artifacts as tables.

## 6. Five most valuable first steps

1. **One deletion PR per family:** commands (D1–D4), schema ladder (D5–D7), API + frontend dead code (D9, D10), and dead
   exports/helpers (D11–D13). Each states the LOC removed and stays green on the failing-name comparison. (S each.)
2. **Scan hot-path fix:** replace the per-file `UnmappedFiles` delete with one set-based delete after the walk, add an
   EXPLAIN-plan test, and make the known-file path skip the second `parseFile`. (S-M; this is #199 1.2's first item,
   with a test that fails today.)
3. **Refresh pipeline:** one ArtistStatistics recompute, plus Lidarr's `RescanArtists` skip matrix, with a test that
   asserts "automatic and unchanged → no scan, no curation". (S + M.)
4. **One import scorer:** write the ranking fixture test, then move the 3 callers onto `lidarr-distance` and delete
   `identification-service.ts` and its two npm deps. (M.)
5. **Provider capability hooks:** add `prepareForDownload` / `classifyDownloadError` / `concurrencyLimit`, delete the
   35 out-of-adapter branches, and use `concurrencyLimit` in the claim loop. This is the seam the
   `download-processor.ts` split will cut along. (M.)

## Not verified

- No runtime timings. Every performance claim is from code reading, except the `UnmappedFiles` query plan.
- The thread on which `retrySqliteBusySync` / `tryShortSqliteWrite` callers run.
- Whether cycle-level download dedupe already hides the duplicate per-artist DownloadMissing (3.2 c).
- The overlap between `download-processor.ts` fallback code and `download-offer-fallback.ts`.
- Whether TagLib + mutagen cover every container the ffmpeg fallback handles.
- Whether `organizeDownload` can be routed through `canonical-manual-import-service`.
- Endpoints in D9 could have external (non-app) consumers; none are documented.
