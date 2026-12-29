# Health diagnostics

Discogenius has two deliberately different health paths.

Docker `HEALTHCHECK` and Compose `depends_on: service_healthy` use `/ping`
(plain `pong`). That probe only asks whether the HTTP server is up.

`GET /health` is liveness: HTTP 200 and JSON `status: "ok"`, plus a
`providerAuth` array with only the name and status of each provider: anyone
can read this address, so no account details. A provider that needs a new login does not change that
status and does not return 503. A reverse proxy that probes `/health` must
not restart the process for it.

`GET /api/health` and authenticated `GET /api/v1/system/status` are the
lightweight snapshots. They inspect writable paths, configured-volume
free space, schema/WAL state, command leases and backlog age, scheduler
queueing, recent/stale imports, persisted projection markers, queue pause, and
locally available downloader capabilities. Executable discovery is cached for
one minute. These probes do not run database table scans, integrity PRAGMAs,
provider requests, MusicBrainz queries, or Servarr requests.

The scheduled `CheckHealth` command collects the same snapshot. The deep check,
`PRAGMA quick_check` and `PRAGMA foreign_key_check`, belongs to the weekly
`BackupDatabase` command and reads the backup copy, on a thread of its own. On a
10 GiB catalogue the check takes long; against the live file it kept a read
snapshot open all that time, so the WAL could not shrink. A bounded summary goes
to the `runtime_controls` row `last_deep_health_result`. Lightweight probes
report the last result and warn when it is missing or older than
`DISCOGENIUS_DEEP_HEALTH_STALE_MS` (14 days by default). A failed deep result
makes health unhealthy until a later backup passes, and no older backup is
removed until then.

Useful thresholds can be changed without a schema migration:

- `DISCOGENIUS_WAL_WARNING_BYTES` and `DISCOGENIUS_WAL_ERROR_BYTES`;
- `DISCOGENIUS_DISK_WARNING_FREE_BYTES` and
  `DISCOGENIUS_DISK_ERROR_FREE_BYTES`;
- `DISCOGENIUS_QUEUE_AGE_WARNING_MS` and
  `DISCOGENIUS_QUEUE_AGE_ERROR_MS`;
- `DISCOGENIUS_IMPORT_STALE_MS`;
- `DISCOGENIUS_DEEP_HEALTH_STALE_MS`.

Catalog connectivity is shown as configured/unknown in the lightweight
snapshot. This is intentional: a liveness request must not generate external
traffic. TIDAL/tiddl authentication is inspected from local credential state.
Other provider and catalog connectivity still needs explicit integration
checks; the HTTP probe does not claim those services are reachable.

Provider login is a separate check, `providers.auth`. It reads the
`ProviderAuthState` table and does not call Deezer or Tidal. `needs_reauth`
is a warning, so the snapshot rolls up to `degraded` (HTTP 200 on
`/api/health`). It is never `unhealthy`. See [PROVIDER_AUTH.md](PROVIDER_AUTH.md).

Library lists page from membership tables, so empty Album/Track projection
markers are informational rather than a health warning.
`ArtistStatistics.updated_at` is reported as evidence, while the dashboard's
in-memory stale-while-revalidate cache age is not currently externally
observable. Health reports that limitation rather than claiming cache freshness.

## Performance measurements

Scan (`RescanFolders`), artist refresh (`RefreshArtist`) and download
(`DownloadAlbum` / `DownloadTrack` / `DownloadVideo`) commands store
`payload.phaseTimings` when their work finishes. `GET /api/v1/command`
returns it as `phaseTimings` on each command. Every value is wall-clock
milliseconds. `totalMs` is the command's own work time:

- Scan: per-artist phases (`cleanOrphansMs`, `indexNewFilesMs`,
  `updateChangedFilesMs`, `backfillAudioFactsMs`, `relinkUnresolvedMs`,
  `backfillCanonicalLinksMs`, `pruneDuplicatesMs`,
  `rebindMonitoredEditionsMs`), summed over artists, plus `folderScanMs`,
  `sidecarBackfillMs`, `artistStatsMs`. A full-library scan adds
  `rootInventoryMs`, `pruneUnmappedMs`, `recheckUnmappedMs` and, with new
  artists, `discoveryMs`. Waits between continuations are not counted.
- Refresh: `metadataRefreshMs`, `providerMatchingMs`, `folderScanMs` (and the
  scan phases), `sidecarBackfillMs`, `curationMs`, `queueDownloadsMs`, and
  `artistStatsMs` (the sum of every statistics refresh in the pipeline).
- Download: `preflightMs`, `providerPrepMs`, `transferMs`, `networkPrefetchMs`
  for the download slot, then `importWaitMs` (ready until an import slot took
  it) and `importMs`. Same-offer retries inside one attempt are included. An
  attempt that fails and is retried later does not keep its time.

Write-lock holds are under `runtime.commands.sqliteWriteLock` in
`GET /api/v1/system/status`. `byLabel` lists each lock label with grants,
total/max/average hold, and wait, sorted by total hold time, since the process
started. Writes outside a labelled gate appear as `sql:<VERB> <Table>`.
`$TOKEN` is the login JWT; drop the header when `ADMIN_PASSWORD` is unset.

    curl -s -H "Authorization: Bearer $TOKEN" http://<host>:3737/api/v1/command?limit=50 \
      | jq '[.[] | select(.phaseTimings) | {id, type, description, phaseTimings}]'
    curl -s -H "Authorization: Bearer $TOKEN" http://<host>:3737/api/v1/system/status \
      | jq '.runtime.commands.sqliteWriteLock | {longestHoldMs, longestHoldLabel, byLabel: .byLabel[:15]}'

Table sizes, read-only inside the container (never on the host database):

    docker exec discogenius node -e "const D=require('/app/node_modules/better-sqlite3');
      const d=new D(process.env.DB_PATH||'/config/discogenius.db',{readonly:true,fileMustExist:true});
      console.table(d.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 20').all())"

`api/src/database/hot-query-plans.test.ts` records the SQL that the scan,
statistics, tag/credit, curation, download-missing and queue paths prepare,
and fails when one of them starts reading a whole table. The full scans that
exist today are listed there with the reason for each.
