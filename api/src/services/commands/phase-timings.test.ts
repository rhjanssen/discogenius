import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("phase-timings");
const musicRoot = path.join(tempDir, "music");
fs.mkdirSync(musicRoot, { recursive: true });

const { db, dbModule } = await openActiveSchemaDb();
const { updateConfig } = await import("../config/config.js");
updateConfig("path", { music_path: musicRoot });
const { DiskScanService } = await import("../mediafiles/library-scan.js");
const { RefreshArtistService } = await import("../music/refresh-artist-service.js");
const { CurationService } = await import("../music/curation-service.js");
const { CommandQueueManager } = await import("./command-queue-manager.js");
const { CommandNames } = await import("./command-names.js");
const { mapJob } = await import("./command-history.js");
const { handleRescanFolders } = await import("./handlers/library-handlers.js");
const { handleRefreshArtist } = await import("./handlers/refresh-handlers.js");
const { resetSqliteWriteMutexStatsForTests } = await import("../../database/sqlite-write-mutex.js");
const { ArtistStatisticsService } = await import("../music/artist-statistics-service.js");
const { writeLockDiagnostics } = await import("./worker/sqlite-write-lock.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

const ARTIST_MBID = "11111111-1111-4111-8111-111111111111";
const RG_MBID = "22222222-2222-4222-8222-222222222222";
const REL_MBID = "33333333-3333-4333-8333-333333333333";
const TRACK_MBID = "44444444-4444-4444-8444-444444444444";
const REC_MBID = "55555555-5555-4555-8555-555555555555";

seedCanonicalAlbum(db, {
  artistMbid: ARTIST_MBID,
  artistName: "Timing Artist",
  releaseGroupMbid: RG_MBID,
  releaseMbid: REL_MBID,
  title: "Timing Album",
  tracks: [{ trackMbid: TRACK_MBID, recordingMbid: REC_MBID, title: "Timing Track", position: 1 }],
});

const artistRow = db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?").get(ARTIST_MBID) as { id: number };
const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo' LIMIT 1").get() as { id: number };
db.prepare(`
  INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path)
  VALUES (?, ?, 'all', 'Timing Artist')
`).run(stereoLibrary.id, artistRow.id);

const artistDir = path.join(musicRoot, "Timing Artist", "Timing Album");
fs.mkdirSync(artistDir, { recursive: true });
const trackedFilePath = path.join(artistDir, "01 - Timing Track.flac");
fs.writeFileSync(trackedFilePath, Buffer.alloc(1024));
const trackedStat = fs.statSync(trackedFilePath);
db.prepare(`
  INSERT INTO TrackFiles (
    artist_metadata_id, file_path, relative_path, filename, extension, library_root, library_slot, library_id,
    file_type, file_size, modified_at, quality, codec, bitrate, sample_rate, bit_depth, channels, duration,
    canonical_artist_mbid, canonical_release_group_mbid,
    canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid
  ) VALUES (?, ?, ?, ?, '.flac', 'music', 'stereo', ?, 'track', ?, ?, 'LOSSLESS', 'FLAC', 900, 44100, 16, 2, 200, ?, ?, ?, ?, ?)
`).run(
  artistRow.id,
  trackedFilePath,
  "Timing Artist/Timing Album/01 - Timing Track.flac",
  "01 - Timing Track.flac",
  stereoLibrary.id,
  trackedStat.size,
  trackedStat.mtime.toISOString(),
  ARTIST_MBID,
  RG_MBID,
  REL_MBID,
  TRACK_MBID,
  REC_MBID,
);

const noopCtx = {
  yieldToEventLoop: async () => {},
  updateCommandDescription: () => {},
  formatWorkflowCommandLabel: (_job: unknown, base: string) => base,
  formatArtistPhaseDescription: (_job: unknown, phase: string) => phase,
} as any;

/** Long enough to dominate timer noise; each stubbed phase takes this long. */
const STUB_MS = 40;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function claim(commandId: number, workerId: string) {
  const claimed = CommandQueueManager.claimForExecution(commandId, workerId, 60_000);
  assert.ok(claimed && claimed.id === commandId);
  return claimed;
}

function readTimings(commandId: number): Record<string, number> {
  const persisted = CommandQueueManager.get(commandId);
  assert.ok(persisted);
  const timings = mapJob(persisted).phaseTimings as Record<string, number> | undefined;
  assert.ok(timings, `command ${commandId} must expose phaseTimings`);
  return timings;
}

test("RescanFolders records where the scan spent its time and which write holds it took", async () => {
  resetSqliteWriteMutexStatsForTests();
  const originalStats = ArtistStatisticsService.refreshAsync;
  (ArtistStatisticsService as any).refreshAsync = async () => { await sleep(STUB_MS); };
  try {
    const commandId = CommandQueueManager.push(CommandNames.RescanFolders, {
      artistIds: [String(artistRow.id)],
      filter: "known",
      skipMetadataBackfill: true,
      trackUnmappedFiles: false,
    });
    await handleRescanFolders(claim(commandId, "test-scan-worker") as any, noopCtx);

    const timings = readTimings(commandId);
    for (const phase of ["folderScanMs", "cleanOrphansMs", "indexNewFilesMs", "updateChangedFilesMs",
      "backfillAudioFactsMs", "pruneDuplicatesMs", "rebindMonitoredEditionsMs", "sidecarBackfillMs"]) {
      assert.equal(typeof timings[phase], "number", `${phase} must be recorded`);
    }
    assert.ok(timings.artistStatsMs >= STUB_MS - 1, `artistStatsMs ${timings.artistStatsMs} must include the stubbed stats refresh`);
    assert.ok(timings.totalMs >= timings.folderScanMs + timings.artistStatsMs - 1, "totalMs covers the phases");
    const scanPhases = ["cleanOrphansMs", "indexNewFilesMs", "updateChangedFilesMs", "backfillAudioFactsMs",
      "pruneDuplicatesMs", "rebindMonitoredEditionsMs"].reduce((sum, phase) => sum + timings[phase], 0);
    assert.ok(scanPhases <= timings.folderScanMs + 1, "scan sub-phases fit inside the folder scan");

    // The tracked file is already indexed, yet indexNewFiles still takes a write hold for it (synthesis 1.2).
    const clearUnmapped = writeLockDiagnostics().byLabel.find((entry) => entry.label === "scan:clear-unmapped");
    assert.equal(clearUnmapped?.grants, 1);
  } finally {
    (ArtistStatisticsService as any).refreshAsync = originalStats;
  }
});

test("RefreshArtist records each pipeline phase on the command", async () => {
  const originalRefresh = RefreshArtistService.refreshArtist;
  const originalMatch = RefreshArtistService.matchArtistProviders;
  const originalCurate = CurationService.processAll;
  (RefreshArtistService as any).refreshArtist = async () => {
    await sleep(STUB_MS);
    return { artistMbid: ARTIST_MBID, metadataChanged: false, isNewArtist: false, shouldHydrateCatalog: false };
  };
  (RefreshArtistService as any).matchArtistProviders = async () => undefined;
  (CurationService as any).processAll = async () => { await sleep(STUB_MS * 2); };
  try {
    const commandId = CommandQueueManager.push(CommandNames.RefreshArtist, {
      artistId: String(artistRow.id),
      artistName: "Timing Artist",
      workflow: "full-monitoring",
    } as any);
    await handleRefreshArtist(claim(commandId, "test-refresh-worker") as any, noopCtx);

    const timings = readTimings(commandId);
    assert.ok(timings.metadataRefreshMs >= STUB_MS - 1, `metadataRefreshMs ${timings.metadataRefreshMs}`);
    assert.ok(timings.metadataRefreshMs < STUB_MS * 2, "curation time is not attributed to the metadata refresh");
    assert.ok(timings.curationMs >= STUB_MS * 2 - 1, `curationMs ${timings.curationMs}`);
    for (const phase of ["providerMatchingMs", "folderScanMs", "indexNewFilesMs", "artistStatsMs"]) {
      assert.equal(typeof timings[phase], "number", `${phase} must be recorded`);
    }
    assert.ok(timings.totalMs >= timings.metadataRefreshMs + timings.curationMs - 1, "totalMs covers the phases");
  } finally {
    (RefreshArtistService as any).refreshArtist = originalRefresh;
    (RefreshArtistService as any).matchArtistProviders = originalMatch;
    (CurationService as any).processAll = originalCurate;
  }
});
