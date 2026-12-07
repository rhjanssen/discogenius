# Known issues, tech debt, and what 3.0 should rewrite

The backend diagnosis and the slice-by-slice roadmap are in the product vision
(`docs/design-review/2026-12-product-vision.md`, [PR #219](https://github.com/rhjanssen/discogenius/pull/219), §6–§11).
This file does not repeat them. It links each production measurement to the code that
produced it, lists the debt a new developer will trip over, and states what to keep.

## 1. What works well (keep it)

| Area | Why it is worth keeping | Where |
|---|---|---|
| Canonical model | MusicBrainz identity, four separate authorities, and typed provider→canonical matches. It prevents the "provider id as identity" bugs that kept recurring before schema 41. | AGENTS.md "Catalogue model"; `docs/SCHEMA_41_AUTHORITY_CUTOVER.md` |
| Curation and planning | The planner is a pure function with set-cover coverage. Plans are mono-provider, and user decisions are never overridden. It is heavily tested (`library-curation-planner.test.ts`, `acquisition-plan-optimizer.test.ts`, `composite-plan-regression.test.ts`, `matching-golden.test.ts`). | `services/music/library-curation-planner.ts`, `acquisition-plan-optimizer.ts` |
| Durable commands | Leases, heartbeats, a watchdog, bounded retries, immutable terminal states, file-mutation journal and checkpoint resume. Restarts mid-import converge. | `services/commands/command-executor.ts`, `mediafiles/file-mutation-journal.ts`, `docs/DOWNLOAD_IMPORT_LIVENESS.md` |
| Lock order | Folder lock, then HDD permit, then write gate. It is written down once and enforced in code (`enterWriteGate` refuses while a permit is held). Imports outrank maintenance on a folder. | `services/commands/disk-admission.ts:1-36` |
| Observability of the writer | Per-label grant, hold and wait stats, plus `[SQLITE-WRITE]` wait logs that name the holders. Every number in §2 came from these. | `database/sqlite-write-mutex.ts` |
| Failure presentation | Raw tool output becomes a category, a one-line summary and a next step, once, on the server. | `services/commands/failure-presentation.ts` |
| Provider auth hold | An expired login holds that provider's queue instead of failing every album. | `docs/PROVIDER_AUTH.md` |
| Lossless conversion output | Verified to keep tags, lyrics, art, bit depth and sample rate (decoded-MD5 check). Change the scheduling, not the conversion. | `mediafiles/lossless-library-conversion.ts:108` |
| Query-plan regression test | Hot queries are checked with EXPLAIN, so a full scan fails CI. | `api/src/database/hot-query-plans.test.ts` |

## 2. Measured production hot spots

Measured on a clone of the production database (about 168k `TrackFiles`, about 50k
`commands`) on images 2.30.1 and 2.30.2. **Status: measured, being addressed in #235** (the
endpoint and DB work is on the parallel branch `agent/issue-235`; file-pass throughput is
#235 PR 2). Re-measure before you trust any of these numbers. Some of them were inflated by
the event-loop stalls that #234 fixed.

| Symptom | Measured | Code | Cause (from reading the code) |
|---|---|---|---|
| `GET /api/v1/track?limit=50` | `candidate_track_ids` CTE takes **31 s** | `services/music/track-query-service.ts:852`, `:864` (`AS MATERIALIZED`) | The candidate set is materialized over all tracks before `LIMIT` applies. |
| ProviderItems without an artist match | **10 s** | `services/metadata/provider-artist-identity-service.ts:834`, `:867`; `provider-artist-manual-match.ts:249` | `NOT EXISTS (… ProviderArtistMatches …)` per `ProviderItems` row. The vision also suggests rewriting `OR EXISTS` as `IN` (AGENTS.md "Performance facts"). |
| `GET /api/v1/queue/details` | **20 s, 12.7 MB** | `routes/v1/queue.ts:401` → `services/download/download-queue-query-service.ts` (on the queue read worker) | No pagination, and a full DTO per row. The UI needs one page of rows plus counts. |
| Failed-command counts | **27–88 s** per `COUNT(*) … WHERE status='failed' AND name IN (…)` | Health path fixed in #234. Remaining callers include `download-queue-reader.ts:257`, `:305` and `download-queue-query-service.ts:838`. | Counts over the whole `commands` table with no fitting index or counter. |
| Writer mutex waits (`[SQLITE-WRITE]`, 22 h on 2.30.2) | **2,222 waits, median 9.7 s, p95 74 s, max 800 s** | See the next rows. | A few long holders serialize everybody, including the main thread's async writes. |
| ↳ `download:schedule` / `handoff:download:schedule` | single holds of **98–146 s** | `download-processor.ts:2006` `processQueue` → `scheduleQueueWithWriteLock` (`:2031`) | The whole queue admission runs inside one write gate. `handoff:` means the mutex was reserved for this waiter (`WaitObserver`, `sqlite-write-mutex.ts:407`). |
| ↳ `batch:lyrics:index-sidecar` | up to **108 s** | `mediafiles/track-lyrics-materializer.ts:255` → `database/write-batcher.ts` `flushBatchedWrites` | The batch has no size cap. Writes queued while waiting all join the next flush, so the hold grows with contention. |
| ↳ `handoff:import:file-record` | **132 s** | `mediafiles/organizer.ts:1893` (`persistLibraryFile`) | The import's file-row write. The hold is mostly time spent waiting behind the holders above. |
| ↳ `statistics:projection-batch` | (in the top holders) | `services/music/artist-statistics-service.ts:400` | Statistics recomputed up to 5 times per artist refresh (vision §7.3). |
| ↳ `metadata-backfill:file` | (in the top holders) | `mediafiles/library-metadata-backfill.ts:1102` | Per-file backfill writes during the library pass. |
| `ConvertLossless` (`lossless_storage=flac`) | **9 files/hour**, an ETA of 166 days for 36,979 files (2.30.3) | `services/commands/audio-file-maintenance.ts:126`; `mediafiles/lossless-library-conversion.ts:24` (`ORDER BY id`); `mediafiles/file-pass-pool.ts` (`runPool`) | See below the table. |

Why `ConvertLossless` is so slow:
- The 4 "workers" are async jobs inside one command, not threads.
- They take file ids in id order, and adjacent ids belong to the same album. So they queue on
  that album's folder lock.
- All jobs carry the same `commandId`, so the log reads "album folder lock held by other
  command 48810" while it is waiting on itself.
- They also share the single HDD permit with `BackfillReplayGain` (83 albums/h).
- The fix being made in #235 PR 2: group the work per album, or hand different albums to
  different jobs.

The main thread also answers `/ping` (the Docker healthcheck). Any synchronous multi-second
query in a request handler makes the container look unhealthy.

## 3. Tech debt you will trip over

- **Six write APIs.** `withSqliteWriteGate` (213 call sites), `withDbWrite` (67),
  `queueBatchedWrite` (8), `runGatedChunkedWrite` (8), `withSqliteWriteMutexSync` (9) and
  `tryShortSqliteWrite` (5). Nothing enforces a hold budget, and an async callback inside the
  gate holds the mutex across `await` (vision §7.1 item 5).
- **1,929 `db.prepare(` call sites.** None are hoisted and there is no statement cache. A
  compile costs about 8–30 µs each (vision §7.2 has the benchmark).
- **Lock fabric spread over about 1,550 lines**: `sqlite-write-mutex.ts` (734),
  `disk-admission.ts` (784), `worker/sqlite-write-lock.ts`, and `media-file-lock.ts`. Each
  layer fixed a real collision, but together they are hard to reason about.
- **Read workers hide slow queries** (queue page, library stats) instead of fixing them.
- **Indirection with no behaviour**: every `services/commands/executors/*-command.ts` forwards
  to a `handlers/*` function.
- **The executor polls every 250 ms** instead of waking on enqueue.
- **Giant backend files**:

  | File | Lines |
  |---|---|
  | `download-processor.ts` | 4,230 |
  | `library-files.ts` | 4,160 |
  | `audio-tag-service.ts` | 4,052 |
  | `organizer.ts` | 3,928 |
  | `media-cover-service.ts` | 2,825 |
  | `refresh-video-service.ts` | 2,768 |
  | `library-scan.ts` | 2,744 |
  | `command-queue-manager.ts` | 2,379 |
  | `refresh-artist-service.ts` | 2,325 |
  | `downloaded-tracks-import-service.ts` | 2,131 |
  | `tidal/tidal.ts` | 2,039 |
- **Giant frontend files**: `AlbumPage` (2,123 lines), `ArtistPage` (2,022), `Library` (1,841),
  `services/api.ts` (1,832), `Auth` (1,705) and `QueueTab` (1,682).
- **Two import scorers**: `identification-service.ts` and `lidarr-distance.ts`.
- **Three live-update paths in the UI**: SSE, a window event bus, and 19 polls (see
  architecture §8).
- **Boot-time migration ladder**: `initDatabase()` runs about a dozen `migrate*`/`ensure*`
  steps on every boot of an existing DB (`database.ts:536-560`).
- **Two schema definitions**: `createBaselineSchemaV41()` and `domain-baseline.ts`. Only the
  first runs.

## 4. Docs that contradict the code

| Doc | Says | Code says |
|---|---|---|
| `docs/ARCHITECTURE.md` "SQLite concurrency" | `busy_timeout` is 1000 ms on every connection; HTTP writes use `withDbWrite` / `runWithAsyncBusyRetry` | The main thread uses `busy_timeout = 0` (`database.ts:122`) and fails fast with `SQLITE_BUSY` on a synchronous write. `runWithAsyncBusyRetry` no longer exists. |
| `AGENTS.md` "Catalogue model" | "no compatibility migrations" | About a dozen additive migrations run at boot (`database.ts:536-560`). Either fold them into `create*Schema()` (vision S3) or change the rule. |
| `docs/STREAMING_PROVIDER_PLUGIN_CONTRACT.md` "Current Provider Shapes" | Lists TIDAL, Apple, Deezer, SoundCloud and YouTube Music | It omits Amazon Music and Spotify, which have adapters in `services/providers/amazon-music/` and `spotify/`. AGENTS.md "Project identity" omits SoundCloud. |
| `docs/ULTRABLUR_DOCUMENTATION.md` | Core-files table: "JPEG data URL"; pages call `setArtworkFromImage` in `onLoad` | It is a PNG (`renderUltraBlurBitmap.ts:197`). Pages use `useUltraBlurHero`. The doc also does not mention the second `UltraBlurBackground` in `Auth.tsx:1266` or the artwork-derived brand ramp (`useArtworkBrandColor` → `FluentThemeProvider`). |
| `docs/UX_AUDIT.md` §2 | "The top bar has Library, Dashboard and Settings, icon-only" | The shell is a Fluent `NavDrawer` (`app/src/components/AppNavDrawer.tsx`) with Library, Wanted, Activity, Discover, Playlists, Settings and System. Four of those routes are placeholders. |
| Issue #235 wording | "4 pool workers" for ConvertLossless | These are async jobs in one command (`runPool`), not the 3-thread command pool. |

## 5. What 3.0 should rewrite, and why

Ordered by payoff. Each item names the vision slice it belongs to, so work stays inside the
roadmap. "Lean first" means try the small change before the rewrite.

1. **One write path with a hold budget** (S8, S9).
   - Why: §2 shows that a handful of labels hold the writer for minutes, and every other write
     waits behind them.
   - The rewrite:
     - `write(label, syncFn)` and `writeChunks(...)` only.
     - A synchronous callback type, so an `await` inside the gate cannot compile.
     - A per-label budget that logs and fails tests when exceeded.
     - A hard cap on `queueBatchedWrite` batches.
     - No synchronous write on the main thread, ever.
     - A statement cache in the `db` proxy.
   - Lean first: keep the existing FIFO mutex. A dedicated writer thread is gate G1 and is
     built only if measurements still need it.
2. **Read models for every UI endpoint** (S6, S16).
   - Why: the 31 s, 20 s and 88 s reads above. A UI endpoint must answer in under 1 s on a
     168k-file library.
   - The rewrite:
     - Paginated, slim DTOs.
     - Counters or indexes for counts.
     - No `MATERIALIZED` candidate sets over whole tables.
     - Then delete the two read workers.
3. **Work scales with change, not library size** (S7, S10, S13).
   - Why: statistics run 5 times per refresh, catalogue reconcile takes one grant per
     edition, and a scan opens new files 2–4 times.
   - The rewrite: Lidarr's refresh skip matrix, diffed catalogue writes, and a scan inner loop
     that filters, then probes, then batch-writes.
4. **Disk scheduler that knows albums and priorities** (#235 PR 2, then generalize).
   - Why: `ConvertLossless` at 9 files/h.
   - File passes, retag, rename and imports should request work per album folder. A shared
     scheduler should hand distinct albums to concurrent jobs, with import priority across
     both the folder lock and the HDD permit. Today the import priority covers only the folder
     lock.
5. **Split `download-processor.ts`** along Lidarr's seams: claim, transfer, completed, failed,
   tracked (S26). Move every provider-id branch into capability hooks (S25).
   - Why: at 4,230 lines this file is where download regressions come from.
6. **Command layer cleanup** (S2).
   - Delete the executor wrappers.
   - Wake on enqueue instead of polling.
   - Dedupe equal commands, as Lidarr's `CommandQueueManager` does.
7. **One schema definition** (S3).
   - Fold the boot migrations into `create*Schema()`.
   - Delete `domain-baseline.ts` and move its 8 test files to the active-schema fixture.
8. **Frontend** ([ui-redesign-fluent.md](ui-redesign-fluent.md); vision S14–S23).
   - One live-update channel.
   - Shell and pages rebuilt on Fluent 2 patterns.
   - A global player.
   - Page files split by section.

**Do not rewrite** without a measured reason:
- the canonical model and match tables;
- the curation planner and acquisition optimizer;
- the provider adapters and their CLIs;
- the lock order;
- failure presentation;
- the lossless conversion output.

---

## 6. 3.0 architecture options (language, runtime, and database)

*Document-only architectural comparison for a small human team starting 3.0.*

**Core diagnosis:** TypeScript / Node.js is **not** the root cause of the
production stalls in §2. Every multi-second stall traced in 2.30.x came from
two architectural choices:

1. **Synchronous `better-sqlite3` work on the Node HTTP main thread** — a slow
   query or unguarded write blocks `/ping` and every concurrent request.
2. **Data model and write-path sprawl** — six write APIs without hold budgets,
   1,929 uncached `db.prepare()` call sites, dual schema definitions, and
   expensive `MATERIALIZED` / unindexed queries over 168k `TrackFiles` and 50k
   `commands`.

### 6.1 Runtime / language comparison

| Option | Pros | Cons | Fit for a small human team |
|---|---|---|---|
| **(a) TypeScript / Node.js with a new core** *(MB recording/release/group model, pure tested planner module, heavy work in worker threads or separate processes, SQLite WAL + single writer)* | Reuses the proven provider adapters (`tidal`, `apple-music`, `deezer`, `youtube-music`, `soundcloud`, `amazon-music`, `spotify`), CLI wrappers (`tiddl`, `apple-music-downloader`, `streamrip`, `yt-dlp`), ~2,900 tests, and shared TS types with the React/Fluent frontend. One language across API and UI. Incremental slice-by-slice migration without a year-long freeze. | Still requires discipline to keep synchronous SQLite and CPU work off the HTTP thread (enforced via worker isolation + a single synchronous-callback writer API + query-plan CI tests). | **Best fit (Recommended).** Highest velocity per developer; solves the actual bottlenecks without throwing away working provider integrations. |
| **(b) .NET / C#** *(Lidarr's stack)* | True multi-threaded async runtime (Kestrel), mature SQLite/Postgres drivers (Dapper/EF Core), direct architectural parity with `.ref_lidarr`, strong static typing and profiling tools. | Full rewrite of all 7 provider adapters, CLI wrappers, audio/tag/ReplayGain pipelines, and ~2,900 tests. Splits the team across C# backend and TypeScript frontend. | Strong if starting from scratch with a .NET-native team; high rewrite tax for an existing TS codebase. |
| **(c) Rust** | Zero-GC predictable latency, tiny memory footprint, single static binary, fearless concurrency and strict type system. | Steepest onboarding and iteration cost for a small team; full rewrite of all provider adapters, HTTP/scraping quirks, and tests; slower UI/API schema iteration. | Over-engineered for an I/O- and CLI-bound self-hosted media manager where downloads, ffmpeg, and SQLite dominate wall time. |

### 6.2 Database comparison: SQLite (WAL + single writer) vs. PostgreSQL

| Dimension | SQLite (WAL + single writer) | PostgreSQL |
|---|---|---|
| **Deployment & ops** | Zero extra containers; single file in `/config`; trivial atomic backup (`VACUUM INTO` / `.backup`). Matches self-hosted `*arr` expectations. | Requires a second container (or embedded PG), connection pooling, version upgrades, and `pg_dump` backups. |
| **Concurrency** | Concurrent readers + single serialized writer. Handles 168k–500k `TrackFiles` easily *when* writes are bounded (<50 ms) and reads are indexed (<100 ms). | True MVCC multi-writer concurrency; long analytics queries never block writers or HTTP. |
| **Failure mode** | A single 100 s write transaction stalls every other writer (`[SQLITE-WRITE]` convoy). | Higher RAM baseline and operational friction for home-lab users. |
| **Recommendation** | **Default for 3.0.** Keep SQLite WAL with a dedicated single-writer discipline (bounded holds, statement cache, indexed read models). | **Only if** Discogenius targets multi-user or multi-million-track libraries where single-writer serialization still bottlenecks after S6/S8/S9. |

### 6.3 Recommendation and subtract-before-add order

**Recommendation for a small human team:** Choose **(a) TypeScript / Node.js
with a new core on SQLite WAL**. Spend the team's budget on the clean
MusicBrainz core, the pure set-cover planner (`deduplication-review.md` §10),
worker-isolated heavy jobs, and the Fluent 2 UI rather than porting 7 streaming
providers to a new language.

**Subtract before you add — delete these first in 3.0:**

1. `api/src/database/schema/domain-baseline.ts` (keep one active schema; fold
   boot-time `migrate*`/`ensure*` steps into `create*Schema()`).
2. Five of the six write APIs (collapse `withSqliteWriteGate`, `withDbWrite`,
   `queueBatchedWrite`, `runGatedChunkedWrite`, `withSqliteWriteMutexSync`,
   `tryShortSqliteWrite` into one `write(label, syncFn)` + `writeChunks(...)`
   with a compile-time synchronous callback and hold budget).
3. The two read-worker shims once read-model queries stay `< 100 ms` on 168k
   files.
4. `api/src/services/commands/executors/*-command.ts` pass-through wrappers
   (dispatch straight to handlers, wake on enqueue).
5. The old 3-stage heuristic inside `library-curation-planner.ts` once the
   pure cost-based set-cover solver is verified on a production clone.

---

## 7. Provenance per track file and lean history (3.0 data model)

*Document-only specification for the 3.0 data model (from Robert's provenance
direction on #235). Reuses and trims existing structures rather than adding a
parallel system.*

### 7.1 What exists today (reuse or replace)

- **`TrackFiles`** (`api/src/database.ts:733-820`) already carries most
  provenance facts on the file row itself:
  - Provider identity: `provider`, `provider_entity_type`, `provider_id`,
    `provider_item_id`, `source_provider`, `source_audio_variant_id`.
  - Delivered audio facts: `quality`, `source_quality`, `imported_quality`,
    `codec`, `bitrate`, `sample_rate`, `bit_depth`, `channels`.
  - Import timestamp: `created_at`.
  - **Missing today:** the specific **provider release/edition ID** that
    supplied the track (a provider track ID can appear on several provider
    editions) and a **`is_gap_fill` flag** distinguishing a controlled
    cross-provider gap-fill track (`deduplication-review.md` §10.5) from the
    edition's primary provider.
  - **Redundant today:** `provider` and `source_provider` overlap; `quality`,
    `source_quality`, and `imported_quality` carry overlapping strings.
- **`history_events`** (`api/src/database/schema/commands.ts:289-301`,
  `api/src/services/commands/history-events.ts`) already exists as an
  append-only event log (`Grabbed`, `TrackFileImported`, `DownloadFailed`,
  `TrackFileDeleted`, `TrackFileRenamed`, `AlbumImportIncomplete`,
  `DownloadImported`, `TrackFileRetagged`, `DownloadIgnored`) with indexes on
  `date`, `artist_id`, `album_id`, `media_id`, and `event_type`.
  - **Gap today:** zero retention or pruning (grows unboundedly), and entity
    IDs are stored as `TEXT` instead of integer FKs.
- **UI badges** already exist in `app/src/components/ui/ProviderQualityPill.tsx`,
  `QualityBadge.tsx`, `providerMarks.ts`, and `TrackInfoDialog.tsx`, rendered
  on `AlbumPage.tsx`, `ArtistPage.tsx`, `TrackList.tsx`, and `Library.tsx`.

### 7.2 Target 3.0 schema (keep the DB lean)

1. **Provenance lives as a few columns on `TrackFiles`** (no separate fat
   provenance table):
   - `source_provider TEXT` (consolidate `provider` / `source_provider` into
     one column in 3.0)
   - `provider_track_id TEXT` (rename/reuse `provider_id`)
   - `provider_release_id TEXT` *(new)* — the provider album/single edition ID
     the track was fetched from
   - `imported_quality TEXT` and `codec TEXT` (already present)
   - `imported_at DATETIME` (existing `created_at`)
   - `is_gap_fill INTEGER NOT NULL DEFAULT 0` *(new)* — `1` when filled by a
     secondary provider under the controlled gap-fill policy
2. **Compact append-only `history_events` with retention & pruning** (reuse
   `history_events`; do not add a second audit table):
   - Keep rows compact: integer FKs (`artist_metadata_id`, `release_group_id`,
     `album_edition_id`, `track_file_id`), short `event_type`, `provider`,
     `quality`, concise `data` JSON only when needed, `created_at`.
   - Add a scheduled pruning pass (e.g. daily) that retains **the last $N$
     events per album (default 50) OR events newer than 180 days**, pruning
     older rows in bounded batches so the table stays small and fast even on
     multi-year libraries.

### 7.3 Low-key UI presentation

Extend the existing provider and quality badges rather than adding a heavy new
widget:

- **Album header (`AlbumPage.tsx` / `ProviderQualityPill.tsx`):** When every
  imported track on the edition comes from one provider, show the existing
  single provider + quality pill unchanged. When an edition has gap-fill or
  mixed-source tracks, show the primary provider pill plus a subtle secondary
  caption or tooltip: e.g. **`All tracks from TIDAL except 2 from Deezer`**
  (grouped by `source_provider` over the edition's `TrackFiles`).
- **Track row & `TrackInfoDialog.tsx`:** Keep the track list clean; show a
  compact provider mark only on tracks whose `source_provider` differs from the
  edition's primary provider (or where `is_gap_fill = 1`), and show full
  provenance (provider, provider track/release ID, codec/quality, import time,
  gap-fill flag, and recent `history_events` — comparable to Lidarr's album
  history tab) inside `TrackInfoDialog` / the album History drawer.
