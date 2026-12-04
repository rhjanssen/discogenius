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
const spatialRoot = path.join(tempDir, "spatial");
const videoRoot = path.join(tempDir, "videos");
const downloadRoot = path.join(tempDir, "downloads");
for (const dir of [musicRoot, spatialRoot, videoRoot, downloadRoot]) {
  fs.mkdirSync(dir, { recursive: true });
}
process.env.DISCOGENIUS_MUSIC_PATH = musicRoot;
process.env.DISCOGENIUS_SPATIAL_PATH = spatialRoot;
process.env.DISCOGENIUS_VIDEO_PATH = videoRoot;
process.env.DISCOGENIUS_DOWNLOAD_PATH = downloadRoot;

const { db, dbModule } = await openActiveSchemaDb();
const { updateConfig } = await import("../config/config.js");
updateConfig("path", {
  music_path: musicRoot,
  spatial_path: spatialRoot,
  video_path: videoRoot,
  download_path: downloadRoot,
});
const { DiskScanService } = await import("../mediafiles/library-scan.js");
const { RefreshArtistService } = await import("../music/refresh-artist-service.js");
const { CurationService } = await import("../music/curation-service.js");
const { CommandQueueManager } = await import("./command-queue-manager.js");
const { CommandNames } = await import("./command-names.js");
const { mapJob } = await import("./command-history.js");
const { handleRescanFolders } = await import("./handlers/library-handlers.js");
const { handleRefreshArtist } = await import("./handlers/refresh-handlers.js");
const { resetSqliteWriteMutexStatsForTests } = await import("../../database/sqlite-write-mutex.js");
const { writeLockDiagnostics } = await import("./worker/sqlite-write-lock.js");
const { downloadBackendRegistry } = await import("../download/download-backend.js");
const { DownloadedTracksImportService } = await import("../mediafiles/downloaded-tracks-import-service.js");
const { DownloadProcessor } = await import("../download/download-processor.js");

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

test("library scan records phase timings and write-lock hold stats", async () => {
  resetSqliteWriteMutexStatsForTests();
  const scanResult = await DiskScanService.scan({ artistIds: [String(artistRow.id)], filter: "known" });
  assert.ok(scanResult.phaseTimings, "DiskScanService.scan must return phaseTimings");
  for (const key of [
    "totalMs",
    "cleanOrphansMs",
    "indexNewFilesMs",
    "updateChangedFilesMs",
    "backfillAudioFactsMs",
    "pruneDuplicatesMs",
    "rebindMonitoredEditionsMs",
  ] as const) {
    assert.equal(typeof scanResult.phaseTimings[key], "number", `phaseTimings.${key} must be numeric`);
    assert.ok(scanResult.phaseTimings[key] >= 0, `phaseTimings.${key} must be non-negative`);
  }

  // Known issue from synthesis A2/1.2: already-tracked file still acquires scan:clear-unmapped write gate.
  const lockDiag = writeLockDiagnostics();
  const clearUnmapped = lockDiag.byLabel.find((entry) => entry.label === "scan:clear-unmapped");
  assert.ok(clearUnmapped && clearUnmapped.grants >= 1, "write-lock byLabel must record scan:clear-unmapped");

  // End-to-end RescanFolders handler persists phaseTimings on command payload and exposes via mapJob.
  const commandId = CommandQueueManager.push(CommandNames.RescanFolders, {
    artistIds: [String(artistRow.id)],
    filter: "known",
    skipMetadataBackfill: true,
    trackUnmappedFiles: false,
  });
  const claimed = CommandQueueManager.claimForExecution(commandId, "test-scan-worker", 60_000);
  assert.ok(claimed && claimed.id === commandId);
  await handleRescanFolders(claimed as any, noopCtx);

  const persisted = CommandQueueManager.get(commandId);
  assert.ok(persisted);
  const mapped = mapJob(persisted);
  const timings = mapped.phaseTimings as Record<string, number> | undefined;
  assert.ok(timings, "RescanFolders command must expose phaseTimings via mapJob");
  assert.equal(typeof timings.totalMs, "number");
  assert.equal(typeof timings.indexNewFilesMs, "number");
  assert.equal(typeof timings.artistStatsMs, "number");
});

test("artist refresh pipeline records phase timings and stats refresh count", async () => {
  const originalRefresh = RefreshArtistService.refreshArtist;
  const originalMatch = RefreshArtistService.matchArtistProviders;
  const originalCurate = CurationService.processAll;
  (RefreshArtistService as any).refreshArtist = async () => ({
    artistMbid: ARTIST_MBID,
    metadataChanged: false,
    isNewArtist: false,
    shouldHydrateCatalog: false,
  });
  (RefreshArtistService as any).matchArtistProviders = async () => undefined;
  (CurationService as any).processAll = async () => undefined;

  try {
    const commandId = CommandQueueManager.push(CommandNames.RefreshArtist, {
      artistId: String(artistRow.id),
      artistName: "Timing Artist",
      workflow: "full-monitoring",
      skipMetadataBackfill: true,
    });
    const claimed = CommandQueueManager.claimForExecution(commandId, "test-refresh-worker", 60_000);
    assert.ok(claimed && claimed.id === commandId);

    await handleRefreshArtist(claimed as any, noopCtx);

    const persisted = CommandQueueManager.get(commandId);
    assert.ok(persisted);
    const mapped = mapJob(persisted);
    const timings = mapped.phaseTimings as Record<string, any> | undefined;
    assert.ok(timings, "RefreshArtist command must expose phaseTimings via mapJob");
    assert.equal(typeof timings.totalMs, "number");
    assert.equal(typeof timings.metadataRefreshMs, "number");
    assert.equal(typeof timings.providerMatchingMs, "number");
    assert.equal(typeof timings.folderScanMs, "number");
    assert.equal(typeof timings.curationMs, "number");
    assert.equal(typeof timings.statsRefreshMs, "number");
    assert.equal(timings.statsRefreshCount, 4, "refresh-scan-curate currently calls ArtistStatisticsService 4 times");
    assert.ok(timings.scanPhases && typeof timings.scanPhases.indexNewFilesMs === "number");
  } finally {
    (RefreshArtistService as any).refreshArtist = originalRefresh;
    (RefreshArtistService as any).matchArtistProviders = originalMatch;
    (CurationService as any).processAll = originalCurate;
  }
});

test("download processor records phase timings across download and import phases", async () => {
  db.prepare(`
    INSERT OR IGNORE INTO ProviderItems (provider, entity_type, provider_id, title)
    VALUES ('tidal', 'track', 'timing-track-1', 'Timing Track')
  `).run();
  const originalResolve = downloadBackendRegistry.resolve.bind(downloadBackendRegistry);
  const originalImport = DownloadedTracksImportService.process;
  (downloadBackendRegistry as any).resolve = () => ({
    download: async (req: { downloadPath: string }) => {
      fs.mkdirSync(req.downloadPath, { recursive: true });
      fs.writeFileSync(path.join(req.downloadPath, "track.flac"), Buffer.alloc(512));
    },
  });
  (DownloadedTracksImportService as any).process = async () => undefined;

  const processor = new DownloadProcessor();
  (processor as any).scheduleNext = () => undefined;
  (processor as any).ensureMetadataReady = async () => undefined;
  try {
    const commandId = CommandQueueManager.push(
      CommandNames.DownloadTrack,
      {
        provider: "tidal",
        providerId: "timing-track-1",
        type: "track",
        title: "Timing Track",
        artist: "Timing Artist",
        slot: "stereo",
        libraryId: stereoLibrary.id,
      },
      "timing-track-1",
    );
    const job = CommandQueueManager.get(commandId);
    assert.ok(job);
    await (processor as any).dispatchDownloadPhase(job);
    await (processor as any).startReadyImports?.();
    const activeImport = (processor as any).activeImports.get(commandId);
    if (activeImport?.promise) {
      await activeImport.promise;
    }

    const persisted = CommandQueueManager.get(commandId);
    assert.ok(persisted);
    const mapped = mapJob(persisted);
    const timings = mapped.phaseTimings as Record<string, number> | undefined;
    assert.ok(timings, "DownloadTrack command must expose phaseTimings via mapJob");
    for (const key of [
      "totalMs",
      "metadataPrepMs",
      "providerPrepMs",
      "preflightMs",
      "transferMs",
      "networkPrefetchMs",
      "importWaitMs",
      "importMs",
    ] as const) {
      assert.equal(typeof timings[key], "number", `download phaseTimings.${key} must be numeric`);
      assert.ok(timings[key] >= 0, `download phaseTimings.${key} must be non-negative`);
    }
  } finally {
    (downloadBackendRegistry as any).resolve = originalResolve;
    (DownloadedTracksImportService as any).process = originalImport;
  }
});
