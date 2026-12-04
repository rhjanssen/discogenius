/**
 * Phase 1.1 measurement runner (Issue #208).
 *
 * Modes:
 *   1. Synthetic local benchmark (default, works without LAN):
 *        npx tsx api/scripts/measure-phase1.ts --synthetic
 *      Seeds a throwaway active-schema SQLite DB (10 artists, 30 albums, 300 tracked files)
 *      and measures scan phase timings, artist refresh pipeline phase timings, write-lock
 *      hold stats by label, table sizes/row counts, and hot-query EXPLAIN plans.
 *
 *   2. Live container readout (LAN agent / operator, read-only HTTP):
 *        npx tsx api/scripts/measure-phase1.ts --url http://192.168.1.50:3737 [--api-key <key>]
 *      Reads /api/v1/system/status (write-lock hold stats + event loop lag) and
 *      /api/v1/command?limit=50 (recent scan/refresh/download phaseTimings), and prints
 *      a read-only `docker exec` snippet for inspecting biggest tables inside the container.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv: string[]) {
  let url: string | null = null;
  let apiKey: string | null = process.env.DISCOGENIUS_API_KEY || null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--url" && argv[i + 1]) {
      url = argv[++i].replace(/\/+$/, "");
    } else if (argv[i] === "--api-key" && argv[i + 1]) {
      apiKey = argv[++i];
    }
  }
  return { url, apiKey };
}

async function runLiveReadout(baseUrl: string, apiKey: string | null): Promise<void> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) headers["X-Api-Key"] = apiKey;

  const statusRes = await fetch(`${baseUrl}/api/v1/system/status`, { headers });
  if (!statusRes.ok) {
    throw new Error(`GET /api/v1/system/status failed: ${statusRes.status} ${statusRes.statusText}`);
  }
  const status = await statusRes.json() as Record<string, any>;

  const cmdRes = await fetch(`${baseUrl}/api/v1/command?limit=50`, { headers });
  if (!cmdRes.ok) {
    throw new Error(`GET /api/v1/command failed: ${cmdRes.status} ${cmdRes.statusText}`);
  }
  const commands = await cmdRes.json() as Array<Record<string, any>>;

  const timedCommands = commands
    .filter((cmd) => cmd.phaseTimings && typeof cmd.phaseTimings === "object")
    .map((cmd) => ({
      id: cmd.id,
      type: cmd.type,
      status: cmd.status,
      description: cmd.description,
      phaseTimings: cmd.phaseTimings,
    }));

  console.log(JSON.stringify({
    mode: "live",
    baseUrl,
    checkedAt: status.checkedAt,
    eventLoopLag: status.runtime?.eventLoopLag ?? null,
    sqliteWriteLock: status.runtime?.commands?.sqliteWriteLock ?? null,
    recentTimedCommands: timedCommands,
    containerBiggestTablesCommand:
      "docker exec discogenius node -e \"const Database=require('better-sqlite3'); const db=new Database('/config/discogenius.db',{readonly:true,fileMustExist:true}); const tables=db.prepare(\\\"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'\\\").all(); console.table(tables.map(t=>({table:t.name,rows:db.prepare('SELECT COUNT(*) c FROM \\\"'+t.name+'\\\"').get().c})).sort((a,b)=>b.rows-a.rows).slice(0,20));\"",
  }, null, 2));
}

async function runSyntheticBenchmark(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-measure-1-1-"));
  const musicRoot = path.join(tempDir, "music");
  const spatialRoot = path.join(tempDir, "spatial");
  const videoRoot = path.join(tempDir, "videos");
  const downloadRoot = path.join(tempDir, "downloads");
  for (const dir of [musicRoot, spatialRoot, videoRoot, downloadRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  process.env.DB_PATH = path.join(tempDir, "discogenius.bench.db");
  process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

  const dbModule = await import("../src/database.js");
  dbModule.initDatabase();
  const db = dbModule.db;
  const { updateConfig } = await import("../src/services/config/config.js");
  updateConfig("path", {
    music_path: musicRoot,
    spatial_path: spatialRoot,
    video_path: videoRoot,
    download_path: downloadRoot,
  });

  const { seedCanonicalAlbum } = await import("../src/test-support/normalized-provider-fixtures.js");
  const { DiskScanService } = await import("../src/services/mediafiles/library-scan.js");
  const { ArtistPipelineService } = await import("../src/services/music/artist-pipeline-service.js");
  const { RefreshArtistService } = await import("../src/services/music/refresh-artist-service.js");
  const { resetSqliteWriteMutexStatsForTests } = await import("../src/database/sqlite-write-mutex.js");
  const { writeLockDiagnostics } = await import("../src/services/commands/worker/sqlite-write-lock.js");

  const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo' LIMIT 1").get() as { id: number };
  const ARTISTS = 10;
  const ALBUMS_PER_ARTIST = 3;
  const TRACKS_PER_ALBUM = 10;
  const artistIds: number[] = [];

  const pad = (n: number, len = 12) => String(n).padStart(len, "0");

  for (let a = 1; a <= ARTISTS; a += 1) {
    const artistMbid = `00000000-0000-4000-8000-${pad(a)}`;
    const artistName = `Bench Artist ${String(a).padStart(2, "0")}`;
    let artistId = 0;

    for (let al = 1; al <= ALBUMS_PER_ARTIST; al += 1) {
      const rgMbid = `10000000-${String(a).padStart(4, "0")}-4000-8000-${pad(al)}`;
      const relMbid = `20000000-${String(a).padStart(4, "0")}-4000-8000-${pad(al)}`;
      const albumTitle = `Album ${al}`;
      const tracks = Array.from({ length: TRACKS_PER_ALBUM }, (_, idx) => {
        const t = idx + 1;
        return {
          trackMbid: `30000000-${String(a).padStart(4, "0")}-4${String(al).padStart(3, "0")}-8000-${pad(t)}`,
          recordingMbid: `40000000-${String(a).padStart(4, "0")}-4${String(al).padStart(3, "0")}-8000-${pad(t)}`,
          title: `Track ${t}`,
          position: t,
        };
      });

      seedCanonicalAlbum(db, {
        artistMbid,
        artistName,
        releaseGroupMbid: rgMbid,
        releaseMbid: relMbid,
        title: albumTitle,
        tracks,
      });

      if (!artistId) {
        artistId = (db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(artistMbid) as { id: number }).id;
        artistIds.push(artistId);
        db.prepare(`
          INSERT OR IGNORE INTO LibraryArtists (library_id, artist_metadata_id, policy, path)
          VALUES (?, ?, 'all', ?)
        `).run(stereoLibrary.id, artistId, artistName);
      }

      const albumDir = path.join(musicRoot, artistName, albumTitle);
      fs.mkdirSync(albumDir, { recursive: true });
      for (const track of tracks) {
        const filename = `${String(track.position).padStart(2, "0")} - ${track.title}.flac`;
        const filePath = path.join(albumDir, filename);
        fs.writeFileSync(filePath, Buffer.alloc(512));
        const stat = fs.statSync(filePath);
        db.prepare(`
          INSERT INTO TrackFiles (
            artist_metadata_id, file_path, relative_path, filename, extension,
            library_root, library_slot, library_id, file_type, file_size, modified_at,
            quality, codec, bitrate, sample_rate, bit_depth, channels, duration,
            canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
            canonical_track_mbid, canonical_recording_mbid
          ) VALUES (?, ?, ?, ?, '.flac', 'music', 'stereo', ?, 'track', ?, ?,
            'LOSSLESS', 'FLAC', 900, 44100, 16, 2, 200, ?, ?, ?, ?, ?)
        `).run(
          artistId,
          filePath,
          `${artistName}/${albumTitle}/${filename}`,
          filename,
          stereoLibrary.id,
          stat.size,
          stat.mtime.toISOString(),
          artistMbid,
          rgMbid,
          relMbid,
          track.trackMbid,
          track.recordingMbid,
        );
      }
    }
  }

  // 1. Measure full library no-op scan (all 300 tracked files unchanged on disk)
  resetSqliteWriteMutexStatsForTests();
  const fullScan = await DiskScanService.scan({ filter: "known", trackUnmappedFiles: false });
  const scanLockStats = writeLockDiagnostics();

  // 2. Measure ArtistPipelineService.executePipeline on 1 artist (network metadata/matching stubbed)
  const origRefresh = RefreshArtistService.refreshArtist;
  const origMatch = RefreshArtistService.matchArtistProviders;
  (RefreshArtistService as any).refreshArtist = async () => ({
    artistMbid: `00000000-0000-4000-8000-${pad(1)}`,
    metadataChanged: false,
    isNewArtist: false,
    shouldHydrateCatalog: false,
  });
  (RefreshArtistService as any).matchArtistProviders = async () => undefined;

  resetSqliteWriteMutexStatsForTests();
  let refreshTimings: unknown = null;
  let refreshLockStats: unknown = null;
  try {
    const pipelineResult = await ArtistPipelineService.executePipeline({
      artistId: String(artistIds[0]),
      artistName: "Bench Artist 01",
      workflow: "full-monitoring",
      skipMetadataBackfill: true,
    });
    refreshTimings = pipelineResult.phaseTimings;
    refreshLockStats = writeLockDiagnostics();
  } finally {
    (RefreshArtistService as any).refreshArtist = origRefresh;
    (RefreshArtistService as any).matchArtistProviders = origMatch;
  }

  // 3. Measure biggest tables in the seeded active-schema database
  const tables = db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all() as Array<{ name: string }>;
  const tableCounts = tables
    .map((t) => ({
      table: t.name,
      rows: (db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get() as { c: number }).c,
    }))
    .filter((t) => t.rows > 0)
    .sort((a, b) => b.rows - a.rows)
    .slice(0, 15);

  // 4. Spot-check the known missing-index query found in EXPLAIN audit
  const trackFilesByArtistPlan = (db.prepare(
    "EXPLAIN QUERY PLAN SELECT id, file_path FROM TrackFiles WHERE artist_metadata_id = ?",
  ).all(artistIds[0]) as Array<{ detail: string }>).map((r) => r.detail);

  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log(JSON.stringify({
    mode: "synthetic",
    dataset: {
      artists: ARTISTS,
      albums: ARTISTS * ALBUMS_PER_ARTIST,
      trackedFiles: ARTISTS * ALBUMS_PER_ARTIST * TRACKS_PER_ALBUM,
    },
    fullScan: {
      artists: fullScan.artists,
      filesIndexed: fullScan.filesIndexed,
      filesUpdated: fullScan.filesUpdated,
      orphansRemoved: fullScan.orphansRemoved,
      phaseTimings: fullScan.phaseTimings,
      writeLock: {
        grants: scanLockStats.grants,
        totalHoldMs: scanLockStats.totalHoldMs,
        averageHoldMs: scanLockStats.averageHoldMs,
        longestHoldMs: scanLockStats.longestHoldMs,
        longestHoldLabel: scanLockStats.longestHoldLabel,
        topOffenders: scanLockStats.byLabel.slice(0, 10),
      },
    },
    artistRefreshPipeline: {
      note: "Network metadata refresh & provider matching stubbed; local scan, curation, and 4x ArtistStatisticsService are real.",
      phaseTimings: refreshTimings,
      writeLock: refreshLockStats,
    },
    biggestSeededTables: tableCounts,
    knownExplainGap: {
      query: "SELECT id, file_path FROM TrackFiles WHERE artist_metadata_id = ?",
      plan: trackFilesByArtistPlan,
    },
  }, null, 2));
}

const { url, apiKey } = parseArgs(process.argv.slice(2));
if (url) {
  await runLiveReadout(url, apiKey);
} else {
  await runSyntheticBenchmark();
}
