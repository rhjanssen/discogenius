# Discogenius Architecture (Current State)

This document describes the current architecture and the stable boundaries we
preserve while iterating. Curation flow lives in
`docs/CURATION_DEDUPLICATION.md`; data-model rules in `docs/DATA_MODEL_TARGET.md`;
the Lidarr folder mapping in `docs/LIDARR_STRUCTURE_ALIGNMENT.md`.

## System shape

Discogenius is a monorepo with a TypeScript backend and frontend:

- `api/` — Express + TypeScript + better-sqlite3 (synchronous DB access only)
- `app/` — React + Vite + Fluent UI v9 + TanStack Query
- `config/` — TOML settings, SQLite metadata DB, auth/runtime state (never
  committed)
- `library/` — managed media roots (stereo music, spatial, videos)

## Stable architectural principles

1. Long-running work runs on the command queue, never inline in route handlers.
2. One download backend per provider; provider-specific tooling stays inside the
   provider adapter/backend.
3. MusicBrainz is canonical identity; providers supply availability, downloads,
   artwork, and allowed metadata supplements only.
4. `TrackFiles` is the canonical on-disk inventory for managed playable media
   (audio and video). `MetadataFiles`, `LyricFiles`, and `ExtraFiles` are the
   Lidarr-style sidecar inventories. A playable row has exactly one
   `library_id`; a physical sidecar may belong to several libraries through its
   normalized `*FileLibraries` association table.
5. Respect lock semantics (`monitor_lock`) as intentional user state; automation
   must never flip a locked monitor value.

## Command queue and lifecycle

The queue mirrors Lidarr: `CommandModel` rows in the `commands` table are
enqueued via the queue manager, drained by an executor on the main thread, and
dispatched to per-command handlers that run on a worker-thread pool.

- `api/src/services/commands/command-queue-manager.ts` — SQLite-backed queue,
  state transitions, dedupe, reorder.
- `api/src/services/commands/command.ts` — exclusivity and dedup gating.
- `api/src/services/commands/command-executor.ts` — main-thread poller/state
  owner; dispatches handler execution to the worker pool.
- `api/src/services/commands/worker/command-worker-pool.ts` — worker-thread
  execution for command handlers and heavy import work.
- `api/src/services/commands/scheduler.ts` — periodic trigger that enqueues due
  scheduled tasks.
- `api/src/services/commands/system-task-service.ts` — shared catalog of
  scheduled tasks and manually triggerable operator commands.
- `api/src/services/commands/command-history.ts` — activity history projection.
- `api/src/services/download/download-processor.ts` — download orchestration;
  heavy import finalization runs on the worker pool.

Routes stay thin. `api/src/routes/v1/queue.ts` is authoritative for live queue
state and reorder; `api/src/routes/v1/command.ts` is the manual enqueue surface;
`api/src/routes/status.ts` is a summary-only control-plane snapshot. Terminal
queue states (`completed`, `failed`, `cancelled`) are immutable so a cancelled
import cannot later overwrite itself as completed once an async worker catches up.

Download pause is durable control-plane state in `runtime_controls`, not an
in-memory UI preference. A pause is persisted before active provider downloads
are cooperatively aborted and returned to their exact queue position; it
survives worker, API, and container restarts without resetting retry evidence.
No new provider download is claimed while paused. An import already running, or
already handed a completed download workspace, is allowed to finish safely.

### Commands

Manual operator commands (via `POST /api/v1/command`, also surfaced through
`/api/v1/system/task` and selected Dashboard run-now actions):

| Command | Purpose | Exclusivity |
| --- | --- | --- |
| `CheckHealth` | Runtime/writable-path/tool/backend diagnostics | Globally exclusive |
| `CompactDatabase` | Rewrites the file without the catalog of artists nobody follows; VACUUM when a quarter of the file is free, or when started by hand | Globally exclusive |
| `CleanupTempFiles` | Remove orphaned staging files | Globally exclusive |
| `UpdateLibraryMetadata` | Backfill/update library metadata sidecars | Globally exclusive |
| `ConfigPrune` | Prune disabled metadata sources, backfill enabled ones | Globally exclusive |

Orchestration commands (scheduler-driven, resolved through the system-task
catalog): `RefreshMetadata`, `MonitoringCycle`, `ApplyCuration`,
`DownloadMissing`, `CheckUpgrades`, `Housekeeping`, `RescanFolders`.

## SQLite concurrency and main-thread responsiveness

SQLite allows one writer at a time. Lidarr also runs three command threads
(`CommandExecutor.THREAD_LIMIT = 3`) against WAL with `BusyTimeout = 1000ms`
and **no per-controller retry loops**. That works because those threads *block*
on SQLite and Kestrel still serves other HTTP requests from the thread pool.

Discogenius cannot copy the blocking part on the HTTP event loop (`better-sqlite3`
is synchronous). It copies the part that actually prevents `database is locked`:
**one writer for the process**, implemented as a SharedArrayBuffer mutex in
`api/src/database/sqlite-write-mutex.ts` and applied to every `db.prepare().run()`
/ `exec` / `transaction`:

- **Command, download, and WAL workers** take the mutex with `Atomics.wait`
  (they can block; they are not the HTTP loop).
- **HTTP and scheduler writes** take it with `Atomics.waitAsync` via
  `withSqliteWriteGate` / `withDbWrite`, so the event loop stays free while
  they wait their turn.
- **SQLite `busy_timeout` is `0` on the main thread** (`api/src/database.ts`) so
  an unguarded synchronous write fails fast with `SQLITE_BUSY` instead of
  stalling HTTP and `/ping`; worker connections use a bounded timeout as a
  backstop only. Do not add per-route `SQLITE_BUSY` retry loops.
- **Chunked catalog writes** still commit in bounded chunks so one refresh
  cannot hold the mutex for tens of seconds.
- **Bounded WAL** (`journal_size_limit`, `wal_autocheckpoint`, WAL maintenance
  thread) keeps the log from ballooning under a write storm.

## Metadata, scan, and import

- `api/src/services/music/refresh-artist-service.ts`,
  `refresh-album-service.ts`, `refresh-video-service.ts` — Lidarr-style
  artist/album/video metadata orchestration.
- `api/src/services/catalog/` — the `CatalogProvider` seam (Servarr Metadata
  Server and local MusicBrainz). See `docs/MB_LOCAL_MODE.md`.
- `api/src/services/metadata/` — MusicBrainz/AcoustID identity enrichment,
  MusicBrainz video sync, artwork resolution, and provider↔MB matching.
- `api/src/services/mediafiles/library-scan.ts` — disk reconciliation/import
  coordination; `import-service.ts` and siblings run the manual import pipeline.
- `api/src/services/mediafiles/metadata-files.ts` — Jellyfin/Kodi NFO/artwork
  sidecar generation (provider data when available, local DB as fallback).
- `api/src/services/extras/` — Lidarr-style `ExtraFiles`/`MetadataFiles`/
  `LyricFiles` write paths, including stereo/spatial lyric sharing across related
  provider recordings.

## Curation and file organization

- `api/src/services/music/curation-service.ts` — MusicBrainz release-group slot
  curation and download-candidate generation.
- `api/src/services/mediafiles/organizer.ts` — stage-to-library organization;
  `library-files.ts` tracks/prunes managed files.

### Write-once staging and single-dataset file passes

To avoid cross-dataset copy churn on NAS/TrueNAS setups where `/downloads` and
each library root (`stereo`, `spatial`, `videos`) live on separate ZFS datasets:

- **Same-filesystem staging**: downloads stage inside a hidden directory under
  the target library root (`<library>/.discogenius-staging/<type>/<provider>/<id>/job_<cmdId>`),
  verified by `stat().dev`. Final placement is an atomic `rename` with zero
  bytes copied. If a library root is not writable, Discogenius logs one warning
  per root and falls back to `/downloads`. Because staging lives inside the
  library roots, the library mounts must be writable and `/downloads` is
  optional (fallback only).
- **Finalize before rename**: cover art, ReplayGain measurements, embedded tags,
  and staged lyric sidecars are finalized in staging before the final rename so
  an imported audio file is never rewritten after it enters the library.
- **Skip unchanged follow-up passes**: `TrackFiles` records `file_size`,
  `modified_at`, `file_hash` (`sha256:...`), `managed_tag_fingerprint`,
  ReplayGain values, and `flac_level8_checked` at import time. Follow-up scans
  and retag/ReplayGain passes skip freshly imported albums without re-reading,
  re-hashing, or rewriting them.
- **Same-dataset maintenance passes**: FLAC level-8 conversion/re-compression
  writes to a hidden temp file beside the target file and renames atomically;
  ReplayGain backfill reads files in place. Neither pass creates temp copies
  under `config/tmp/file-passes`.
- **Crash safety at boot**: startup recovery resumes active/parked staging
  workspaces. Housekeeping prunes finished jobs plus unreferenced staging
  orphans older than 24 hours without prompting. `.discogenius-staging` is
  ignored by disk scans.
- `api/src/services/config/naming.ts` — Lidarr-compatible naming renderer.
  Supports Discogenius camelCase tokens plus Lidarr-style aliases (normalized
  space/underscore/dot/dash-insensitive), the `CleanTitle`/`TitleThe`/
  `CleanTitleThe` cleaners, numeric formatting (`{trackNumber:00}`), and quality
  tokens (`{quality}`, `{codec}`, `{bitrate}`, `{sampleRate}`, …). Templates are
  validated server-side; unknown tokens resolve to empty and empty paths
  normalize to `Unknown`.

MusicBrainz identity behavior: artist refresh resolves `Artists.mbid` and stores
match status in `metadata_identity_status`; release-group metadata lives in
`Albums` (provider album IDs never define album identity); provider UPC/ISRC stay
in `ProviderItems` and are not copied into catalog columns in normal Servarr mode;
MusicBrainz videos are `Recordings` with `IsVideo = 1`. Unmatched provider
videos remain `ProviderItems`; they do not create provisional recordings.
Accepted `ProviderVideoMatches` must target an existing MusicBrainz video
recording. Artwork resolution is metadata-source first (Servarr/CAA), provider
artwork as fallback.

## Logging, playback, and events

- `api/src/services/config/app-logger.ts` — in-process log buffer + JSONL
  persistence under `config/logs/`.
- `api/src/services/commands/health.ts` — health snapshot (runtime, writable
  paths, tool availability, downloader/backend capability checks).
- `api/src/routes/playback.ts` — signed browser playback backed by the active
  provider; browser-incompatible Atmos/Hi-Res audio is transcoded to a
  browser-safe path so downloaded playback stays usable.
- `api/src/services/commands/app-events.ts`,
  `api/src/services/download/download-events.ts` — typed event bus and download
  progress stream. Scan completion drives an event-driven handoff to curation.

## Data and state model

Primary persisted entities: `Artists`/`ArtistMetadata`/`ArtistStatistics`;
`Albums`/`AlbumEditions`/`Tracks`/`Recordings`;
`ProviderItems`/`ProviderEditionMembers` and typed `Provider*Matches`;
`Libraries`/`LibraryAlbums`/`LibraryEditions`; acquisition plans; `TrackFiles`;
`MetadataFiles`/`LyricFiles`/`ExtraFiles`; `UnmappedFiles`;
`metadata_identity_status`; `history_events`; `commands`; `scheduled_tasks`;
`monitoring_runtime_state`; `quality_profiles`; `config`.

Operational semantics:

- monitor = eligible for automation; `monitor_lock` = manual override automation
  must not flip; `redundant` = why a release is filtered out of active curation.
- MusicBrainz tables are the canonical metadata graph. Provider data is a
  resource layer: `ProviderItems` are offers; typed artist, edition, track, and
  video match tables are the only provider↔MusicBrainz edges; provider UPC/ISRC
  remains provider-scoped matching evidence.
- Libraries select concrete `AlbumEditions`, and acquisition plans bind those
  selections to accepted provider-edition and provider-track matches. Stereo
  and spatial may select different editions or sources within one album.
- Configured libraries may share a filesystem root. That never makes a playable
  file multi-owned: imports must carry `library_id`, and root-only resolution
  succeeds only for one matching library. Sidecars and extras are different:
  one physical row is associated with every owning library through
  `MetadataFileLibraries`, `LyricFileLibraries`, or `ExtraFileLibraries`, and is
  physically deletable only after its final association is released.
- Provider rows store only normalized availability/action fields plus compact
  selected-offer snapshots — not raw response blobs — and must not create
  canonical artists/albums/releases/tracks or wanted state by themselves.
- `Recordings` is the canonical extension point for MusicBrainz audio
  recordings, spatial/alternate mixes, and video recordings (MusicBrainz and/or
  YouTube watch id). Providers match onto those rows; they do not *be* the
  identity. A provider clip with no catalog hit may mint a `provider_catalog`
  recording as a last resort.
  `RecordingRelations` stores MusicBrainz `music_video_for` links plus inferred
  relations like `same_lyrical_content`.
- Lyrics are sidecar files in `LyricFiles`; the payload is never stored in
  metadata tables. `library_slot` remains a placement/format hint, not ownership.

## Workflow topology

Artist lifecycle: queue a workflow entry (refresh/scan/curation/monitoring) →
metadata refresh and/or library scan → scan completion emits events → curation
updates MusicBrainz-driven wanted/redundant state → provider availability fills
selected slot resources → download-missing queues concrete jobs only for wanted
slots with an available offer → download processor fetches, organizer commits →
library/sidecar cleanup runs as needed.

Monitoring lifecycle: the scheduler drives periodic metadata/root-scan passes;
follow-up chaining is explicit (refresh → root scan → curation → download
missing). `/api/v1/system/task` projects scheduled tasks and manual operator
commands with active state, last/next execution, and run-now capability.

`/api/v1/system/task/control` pauses everything except downloads and imports,
which have their own pause. The state is a row in `runtime_controls`, so it
survives a restart. A running command that writes library files stops at its
next safe point (`CommandQueueManager.stopRequested`); any other one is stopped
with its worker. Both go back in the queue.

## Auth and connection model

App access and provider access are separate concerns. `AppBootstrapGate` blocks
the shell only for Discogenius app auth; missing provider auth does not block
local-library navigation. Provider auth state is polled and controls remote
catalog and login-required features. Provider authentication is optional for
MusicBrainz library management; downloads, previews, followed artists, provider
artwork, and provider lyrics require a capable connected provider.

## Boundaries we intentionally keep

- No downloader invocations outside a provider's registered download backend.
- No heavy route-level orchestration for scan/import/curation/download.
- No provider-shaped shadow file state. Playable media lives in `TrackFiles`;
  sidecars live in the Lidarr-style extra-file tables.
- No lock-blind monitor updates.
