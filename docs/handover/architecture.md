# Architecture (as built, 2.30.3)

All paths are relative to the repo root. Line numbers are from `main` at 735a9d9d and will
drift. Search for the symbol if a line has moved. Size of the backend for orientation:
about 171k lines of non-test TypeScript under `api/src`, plus 341 `*.test.ts` files.

## 1. Processes and threads

One container (`docker-compose.yml`: service `discogenius`, plus an optional
`apple-music-wrapper` sidecar for Apple decryption). Inside it, one Node process:

| Thread | Started in | What runs there |
|---|---|---|
| Main (HTTP + SSE + scheduler + executor loop) | `api/src/server.ts:362` (`app.listen`), boot work at `:365-435` | Express routes, the SSE stream (`api/src/routes/events.ts`), `CommandExecutor.loop()`, the scheduler tick, token refresh, the stored-matcher replay. Must never run a multi-second synchronous query: it also answers `/ping`, which is the Docker healthcheck. |
| Command worker pool, default 3 threads + 2 for imports | `CommandWorkerPool.start()` (`api/src/services/commands/worker/command-worker-pool.ts:171`, `new Worker` at `:297`) | One command handler at a time per thread, each with its own better-sqlite3 connection. Room for `DISCOGENIUS_SCHEDULER_THREAD_LIMIT` (default 3) commands plus `DISCOGENIUS_MAX_CONCURRENT_IMPORTS` (default 2) imports of finished downloads, so neither waits for the other. The download worker asks the main thread for an import and gets its progress and result back as messages. |
| Download worker, 1 thread | `downloadProcessor.initialize()`; `ensureWorker()` at `api/src/services/download/download-processor.ts:4008` | Claims download commands, runs provider CLIs as child processes (`tiddl`, Apple downloader, Streamrip, `yt-dlp`, Votify, Amazon bridge), then hands the finished workspace to an import on the command pool. Event-driven, not polled (`processQueue`, `:2006`). |
| Read workers | `api/src/services/database/read-workers.ts`, started in `server.ts` | Run the named reads in `read-queries.ts` (statistics, queue and history pages, missing editions, matcher replay scan) on read-only connections, so a slow read never stops `/ping`. |
| WAL maintenance worker | `api/src/services/database/wal-maintenance.ts:67` | Periodic checkpoints so the WAL does not grow without bound. |

Child processes, not threads, do the CPU-heavy media work: `ffmpeg`/`ffprobe`, `flac`,
`fpcalc`, Mutagen (`api/src/services/mediafiles/mutagen-cover-bridge.py`), and the provider
downloaders. Library file passes (ALAC→FLAC, FLAC recompress, ReplayGain) run N async jobs
inside **one** command (`runPool` in `api/src/services/mediafiles/file-pass-pool.ts`). N comes
from `filePassWorkerCount()`: the `quality.file_pass_workers` setting, else half the CPU
threads, capped at 4 when any library root is (or looks) rotational. Each job copies to a
scratch dir under the folder lock and HDD permit, encodes with no lock held, and copies back
under the lock again (header comment of `file-pass-pool.ts`).

A read worker keeps the app answering; it does not make the read cheaper, and a long read holds a
WAL snapshot that blocks the checkpoint. So the queries themselves stay index-bound
(`hot-query-plans.test.ts`). Production has no planner statistics: where SQLite would pick an index
on a column with few values, the query names its index.

## 2. Command queue

Lidarr's model, ported to Node. Code: `api/src/services/commands/`.

| Piece | File | Notes |
|---|---|---|
| Names | `command-names.ts` | `CommandNames`, plus the `DOWNLOAD_*`, `NON_DOWNLOAD_*` and catalogue-hydration groups. |
| Definitions | `command-registry.ts` (`COMMAND_DEFINITIONS`, `:150`) | Per command: `requiresDiskAccess`/`diskScope`, `isExclusive`, `isTypeExclusive`, `isLongRunning`, system-task metadata, file-checkpoint resume. |
| Storage and state machine | `command-queue-manager.ts` (`CommandQueueManager`, 2,379 lines) | `commands` table: enqueue, dedupe, claim, reorder, terminal states. Terminal states are immutable, so a cancelled import cannot later mark itself complete. |
| Start gating | `command.ts` (`CommandManager.canStartCommand`, `:50`) | Exclusivity, interrupted file changes first, a completed download before other disk work. The reason is shown with the waiting task. |
| Executor | `command-executor.ts` (`CommandExecutor.loop`, `:268`) | Main thread. Polls every 250 ms (`DISCOGENIUS_SCHEDULER_POLL_MS`), fills free pool slots from the top 20 pending non-download commands, owns leases (5 min), heartbeats (30 s), the watchdog, retries with backoff, and the abandoned-file-mutation sweep. Dispatches via `CommandWorkerPool.run` (`:436`). |
| Dispatch inside the worker | `command-context.ts` (`executeCommand`, `:177`) → `executors/registry.ts` (`commandExecutors`) → `handlers/*.ts` | Each `executors/*-command.ts` class only forwards to a `handle*` function in `handlers/`. That wrapper layer is pure indirection (vision D2). |
| Scheduler | `scheduler.ts` (`pollScheduledTasks`, `:814`; tick at `:950`) | Each tick runs **inside** `withSqliteWriteGate(..., 'scheduler:tick')` and enqueues due tasks: monitoring cycle, metadata refresh, rescan, curation, download missing, upgrades, housekeeping, lossless/ReplayGain passes. |
| System tasks | `system-task-service.ts`, routes `api/src/routes/system-task.ts` | Run-now and scheduled-task list for the UI. |
| Downloads | `api/src/services/download/` | Download commands are **not** drained by `CommandExecutor`. The download worker claims them (`scheduleQueueWithWriteLock`, `download-processor.ts:2031`). The import phase reuses the same command id under the name `ImportDownload` (`:990-999`), so one queue row covers download and import. |

Handlers must converge when re-run after a crash (AGENTS.md). File-writing commands resume
from durable checkpoints (`command-file-checkpoint.ts`, `command-file-work-repository.ts`,
`mediafiles/file-mutation-journal.ts`).

## 3. SQLite: the writer mutex, the write gate, and disk admission

better-sqlite3 is synchronous and every thread has its own connection to one WAL database.
SQLite allows one writer, so the app adds its own admission layers. **Lock order, never
inverted** (header of `api/src/services/commands/disk-admission.ts:1-36`):

1. **Album-folder lock** (`withAlbumFolder` / `withAlbumFolders`): 256 hash lanes in a
   SharedArrayBuffer inherited by every worker. Import waiters outrank retag, rename and
   rescan (`IMPORT_RESERVED`).
2. **HDD I/O permit** (`withHddIoPermit`): a FIFO ticket queue, default limit 1
   (`DISCOGENIUS_HDD_IO_LIMIT`, 1–8). Taken only while holding a folder lock. Import priority
   does **not** jump this queue.
3. **SQLite write gate**: `withSqliteWriteGate(work, label)` (`api/src/database.ts:432`) →
   `enterWriteGate` (`disk-admission.ts:328`, refuses while a permit is held) →
   `withGlobalSqliteWriteLock` (`services/commands/worker/sqlite-write-lock.ts`) → the
   process-wide FIFO mutex in `api/src/database/sqlite-write-mutex.ts`.

How the mutex behaves:
- Workers wait with `Atomics.wait`. The main thread waits with `Atomics.waitAsync`, and a
  **synchronous** write on the main thread fails fast with `SQLITE_BUSY`, because
  `SQLITE_BUSY_TIMEOUT_MS = isMainThread ? 0 : 1000` (`database.ts:122`).
- The `db` export is a Proxy (`database.ts:218`) that routes `run`, `exec` and `transaction`
  through the mutex, so even an unlabelled write takes it.
- It records per-label grants, holds and waits (`SqliteWriteLabelStats`). A wait longer than
  the slow threshold logs `[SQLITE-WRITE] <label> waited <ms> ... held by: <holders>`
  (`sqlite-write-mutex.ts:435`). A holder named `handoff:<label>` means the mutex was free
  but reserved for an older waiter with that label (`WaitObserver`, `:407-437`).
- Small, frequent writes go through `queueBatchedWrite(label, fn)`
  (`api/src/database/write-batcher.ts`): one grant per batch, labelled `batch:<label>`.
  **There is no cap on batch size** (`flushBatchedWrites` takes the whole pending array), so
  under contention a batch grows, and so does its hold.

There are six write entry points today (non-test call counts from `rg`):
`withSqliteWriteGate` 213, `withDbWrite` 67, `queueBatchedWrite` 8, `runGatedChunkedWrite` 8,
`withSqliteWriteMutexSync` 9, `tryShortSqliteWrite` 5. The vision (§7.1, §9.1, slice S8)
proposes collapsing these to `write()` + `writeChunks()` with a hold budget per label.

Rules that the code enforces or relies on: no file, network or child-process I/O inside the
gate. Release the permit before taking the gate. Never nest folder locks.

## 4. Catalogue and providers

- **Catalogue (canonical identity).** `api/src/services/catalog/`: the `CatalogProvider` seam.
  - Default: the online Servarr metadata server (`servarr-metadata-catalog-provider.ts`, client
    in `services/metadata/servarr-metadata.ts`). It strips ISRC/UPC.
  - Optional: local MusicBrainz over Postgres (`postgres-musicbrainz-catalog-provider.ts`,
    `local-musicbrainz-catalog-provider.ts`; see `docs/MB_LOCAL_MODE.md`). It gives exact
    ISRC/UPC.
  - Refresh orchestration lives in `services/music/refresh-artist-service.ts`,
    `refresh-album-service.ts` and `refresh-video-service.ts`. `ArtistPipelineService`
    (`services/music/artist-pipeline-service.ts`) sequences intake: metadata, provider
    matching, scan, sidecars, curation, download queueing.
- **Providers (availability and downloads).** `api/src/services/providers/<id>/` for
  `tidal`, `apple-music`, `deezer`, `youtube-music` and
  `soundcloud`.
  - The contract is `StreamingProvider` in `services/providers/streaming-provider.ts:112`,
    with `ProviderCapabilities`/`ProviderManifest` at `:5`/`:44`.
  - Download backends register through `services/download/download-backend.ts`
    (`DownloadBackendRegistryClass`).
  - Core code imports from `services/providers/index.ts`.
  - Registration is compile-time. Some core modules still import provider-private helpers
    (contract doc, "Modularity").
- **Provider → canonical.** Provider resources live in `ProviderItems`. The only
  provider→canonical link is the typed match tables: `ProviderEditionMatches`,
  `ProviderTrackMatches`, `ProviderVideoMatches` and `ProviderArtistMatches`.
  - Track matching: `services/music/provider-track-matcher.ts`. `matcher_version` 5 is a cache
    generation, not a veto. The local replay is `matcher-replay-service.ts`, started after
    listen.
- **Auth.** Each provider reports login expiry as `ProviderAuthError`. The download queue then
  holds that provider's albums (`docs/PROVIDER_AUTH.md`).

## 5. Curation and acquisition planning

The full description is in [CURATION_DEDUPLICATION.md](../CURATION_DEDUPLICATION.md), and a
review is in issue #235 PR 4 (`docs/handover/deduplication-review.md`). The code path:

1. **Pick editions.** `LibraryCurationService` (`services/music/library-curation-service.ts:134`)
   loads candidates and calls the pure planner (`library-curation-planner.ts`).
   - With automatic curation on, the planner is `curateLibraryReleases` (`:411`): recording-set
     coverage across release groups.
   - With it off, the planner is `selectPlainLidarrEditions` (`:582`): one edition per release
     group.
   - The result is written to `LibraryAlbums` / `LibraryEditions`. User decisions
     (`decision = 'user'`, `LibraryUserExclusions`) are never overridden.
2. **Fit offers.** `enumerateAcquisitionPlans` (`services/music/acquisition-plan-optimizer.ts:1124`)
   fits accepted provider offers onto each selected edition: a per-edition minimum set cover.
   Every plan uses one provider only. It is stored by `acquisition-plan-repository.ts`.
3. **Queue downloads.** `download-missing-service.ts` queues the incomplete plan assignments.

Curation reads outside the write gate and persists per edition under short gates
(`library-curation-service.ts:341-410`).

## 6. Import pipeline

Two entries share the organizer and tag writer:

- **Downloaded.**
  1. Download worker: provider CLI → workspace.
  2. Durable import handoff. The command waits here for disk admission.
  3. `ImportDownload` handler on the command pool (`handlers/import-handlers.ts`).
  4. `downloaded-tracks-import-service.ts`: organize, then `reconcileImportedDownload`
     (`:1431`) inside a write gate (`:1684`).
  5. `organizer.ts`: move and rename, then `persistLibraryFile` under the gate labelled
     `import:file-record` (`:1893`).
  6. Tags: `audio-tag-service.ts`.
  7. Sidecars, artwork and lyrics: `import-finalize-service.ts` (`finalizeImportedDirectories`)
     and `track-lyrics-materializer.ts`.

  Each step reports the exact `TrackFiles.id` it produced. A short hybrid or YouTube import
  keeps what it organized and leaves only the missing tracks wanted.
- **Disk scan and manual import.**
  - `library-scan.ts` (`DiskScanService`, `:381`) reconciles roots against `TrackFiles`.
  - Unknown files go to `UnmappedFiles` (`unmapped-files.ts`) and are identified by
    `library-scan-metadata-match.ts`, `lidarr-distance.ts`, `folder-auto-import-plan.ts`, and
    AcoustID for files with no MBID (`acoustid-identification-service.ts`, `fingerprint.ts`).
  - Manual import: `canonical-manual-import-service.ts`, with the decision engine in
    `services/import-decision/engine.ts`.
  - `identification-service.ts` is a second, older scorer that the vision marks for deletion
    (D8).

Liveness, heartbeats, upgrade replacement and restart resume:
[DOWNLOAD_IMPORT_LIVENESS.md](../DOWNLOAD_IMPORT_LIVENESS.md).

## 7. Database schema

- **Production schema**: `createBaselineSchemaV41()` in `api/src/database.ts:723`, built by
  `initDatabase()` (`:514`) on an empty database. Version is `BASE_SCHEMA_VERSION = 46`
  (`api/src/database/schema/version.ts`), and a mismatch is a reset.
  - On an existing database, `initDatabase()` still runs about a dozen additive
    `migrate*`/`ensure*` steps at every boot (`database.ts:536-560`), each commented "user_version
    stays 46". This is a live migration ladder, despite AGENTS.md saying there are none.
  - Table families are split across `api/src/database/schema/*.ts` (`catalog.ts`, `files.ts`,
    `library-v41.ts`, `commands.ts`, `search.ts`, ...).
- **`api/src/database/schema/domain-baseline.ts`** (`createCurrentDomainSchema`): the
  aspirational core schema. It is contract-tested by 8 test files and **never created at
  runtime**. A test against it proves nothing about production.
  - Production-service tests must use `api/src/test-support/active-schema-fixture.ts`.
  - The vision (D6, slice S3) deletes `domain-baseline.ts`.
- **Model in one line**:
  - Catalogue: `ArtistMetadata`, `Albums` (release groups), `AlbumEditions` (releases),
    `Tracks`, `Recordings`.
  - Provider facts: `ProviderItems`, `ProviderItemAudioVariants`, `ProviderEditionMembers`.
  - Typed matches: `Provider*Matches`.
  - Per-library state: `LibraryArtists`, `LibraryAlbums`, `LibraryEditions`, `LibraryVideos`,
    acquisition plans.
  - Inventory: `TrackFiles` plus the sidecar tables `MetadataFiles`, `LyricFiles` and
    `ExtraFiles`.
  - Runtime: `commands`, `DownloadQueue`, journals, `history_events`.
  - See [DATA_MODEL_TARGET.md](../DATA_MODEL_TARGET.md).
- **Triggers**: 16 in `schema/catalog.ts` and 15 in `schema/search.ts`. FTS is maintained per row.

## 8. HTTP API and frontend wiring

- Routes are in `api/src/routes/` (v1 resources under `routes/v1/`) imported at `server.ts:10-38` and mounted from `:229`.
  Routes are mostly thin. The exception is `routes/search.ts`, which has 13 `db.prepare` calls
  (the vision moves that handler into a service).
- The frontend (`app/`) talks to the API through `app/src/services/api.ts` (1,832 lines),
  TanStack Query hooks in `app/src/hooks/`, and an SSE stream.
- There are three live-update paths:
  - an SSE stream from `routes/events.ts`, with 16 `AppEvent` types in
    `services/commands/app-events.ts`;
  - a window event bus, with 120 `dispatchActivityRefresh` / `dispatchLibraryUpdated` /
    `dispatchMonitorStateChanged` calls;
  - 19 `refetchInterval` polls.

  The vision's slice S15 collapses them into one.
- Frontend structure: see [ui-redesign-fluent.md §0](ui-redesign-fluent.md#0-what-exists-today).
