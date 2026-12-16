import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../test-support/active-schema-fixture.js";
import { seedScaleFixture } from "../test-support/scale-fixture.js";
import type { StreamingProvider } from "../services/providers/streaming-provider.js";

const { tempDir } = prepareActiveSchemaEnv("fast-ui-reads");
const musicRoot = path.join(tempDir, "music");
fs.mkdirSync(musicRoot, { recursive: true });
process.env.DISCOGENIUS_MUSIC_PATH = musicRoot;
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";

const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

const { invalidateProviderRegistryCache, serializeProvider } = await import("./providers.js");

const { LibraryStatsQueryService } = await import("../services/music/library-stats-query-service.js");
const { readLibraryStats } = await import("../services/music/library-stats-reader.js");
const { DownloadQueueQueryService } = await import("../services/download/download-queue-query-service.js");
const { ArtistQueryService } = await import("../services/music/artist-query-service.js");
const { listTracks } = await import("../services/music/track-query-service.js");
const { collectHealthDiagnosticsSnapshot } = await import("../services/commands/health.js");
const { ProviderArtistIdentityService } = await import("../services/metadata/provider-artist-identity-service.js");
const { TrackLibraryIndexService } = await import("../services/music/track-library-index-service.js");

test("LibraryFileCounters stays exact across TrackFiles insert, file_size update, and delete", () => {
  const before = db.prepare("SELECT file_count, total_size_bytes FROM LibraryFileCounters WHERE singleton_id = 1").get() as {
    file_count: number;
    total_size_bytes: number;
  };
  assert.equal(before.file_count, 0);
  assert.equal(before.total_size_bytes, 0);

  const stereoId = (db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number }).id;
  const inserted = db.prepare(`
    INSERT INTO TrackFiles (library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class, file_size)
    VALUES (?, 'stereo', '/music/counter-test.flac', 'counter-test.flac', '/music', 'counter-test.flac', '.flac', 'track', 'audio', 12345)
    RETURNING id
  `).get(stereoId) as { id: number };

  let counter = db.prepare("SELECT file_count, total_size_bytes FROM LibraryFileCounters WHERE singleton_id = 1").get() as {
    file_count: number;
    total_size_bytes: number;
  };
  assert.equal(counter.file_count, 1);
  assert.equal(counter.total_size_bytes, 12345);

  db.prepare("UPDATE TrackFiles SET file_size = 54321 WHERE id = ?").run(inserted.id);
  counter = db.prepare("SELECT file_count, total_size_bytes FROM LibraryFileCounters WHERE singleton_id = 1").get() as {
    file_count: number;
    total_size_bytes: number;
  };
  assert.equal(counter.file_count, 1);
  assert.equal(counter.total_size_bytes, 54321);

  db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(inserted.id);
  counter = db.prepare("SELECT file_count, total_size_bytes FROM LibraryFileCounters WHERE singleton_id = 1").get() as {
    file_count: number;
    total_size_bytes: number;
  };
  assert.equal(counter.file_count, 0);
  assert.equal(counter.total_size_bytes, 0);
});

test("serializeProvider with cache and probe budget bounds slow remote auth probes and warms cache in background", async () => {
  invalidateProviderRegistryCache("slow-remote-provider");
  let resolveProbe!: () => void;
  let probeCalls = 0;
  const provider = {
    id: "slow-remote-provider",
    name: "Slow Remote",
    capabilities: {
      catalogSearch: true,
      artistCatalog: true,
      followedArtists: false,
      audioPreviews: false,
      audioDownloads: false,
      lossyStereo: true,
      losslessStereo: false,
      hiResStereo: false,
      spatialAudio: false,
      lyrics: false,
      musicVideos: false,
      videoPreviews: false,
      videoDownloads: false,
      artwork: true,
      editorialMetadata: false,
      providerIds: true,
    },
    isAuthenticated: () => true,
    getAuthStatus: async () => {
      probeCalls++;
      await new Promise<void>((resolve) => {
        resolveProbe = resolve;
      });
      return {
        connected: true,
        tokenExpired: false,
        refreshTokenExpired: false,
        hoursUntilExpiry: 24,
        canAccessShell: true,
        canAccessLocalLibrary: true,
        remoteCatalogAvailable: true,
        canAuthenticate: true,
        premium: true,
      };
    },
  } as unknown as StreamingProvider;

  const t0 = performance.now();
  const cold = await serializeProvider(provider, true, { useCache: true, probeBudgetMs: 40 });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `expected bounded cold probe (<200ms), got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(cold.authenticated, true);
  assert.equal(cold.premium, undefined, "timed-out probe falls back to local state without blocking");
  assert.equal(probeCalls, 1);

  // Let the background probe settle, then verify cached warm read picks up premium: true without re-probing.
  resolveProbe();
  await new Promise((resolve) => setImmediate(resolve));

  const warm = await serializeProvider(provider, true, { useCache: true, probeBudgetMs: 40 });
  assert.equal(warm.authenticated, true);
  assert.equal(warm.premium, true);
  assert.equal(probeCalls, 1, "warm cache must not trigger a duplicate remote probe");
  invalidateProviderRegistryCache("slow-remote-provider");
});

test("seeded scale fixture serves all S1 UI read paths accurately and under 300 ms", async () => {
  const summary = seedScaleFixture(db, {
    trackFiles: 5_000,
    commands: 5_000,
    downloadQueue: 500,
    artists: 200,
    monitoredArtists: 100,
    providerArtists: 1_000,
    unmatchedProviderArtists: 100,
  });

  // 1. /api/v1/stats
  LibraryStatsQueryService.clearCache();
  const tStats = performance.now();
  const stats = await LibraryStatsQueryService.getSnapshot();
  const statsMs = performance.now() - tStats;
  assert.ok(statsMs < 300, `stats took ${statsMs.toFixed(1)}ms`);
  assert.equal(stats.artists.total, summary.artists);
  assert.equal(stats.artists.monitored, summary.monitoredArtists);
  assert.equal(stats.files?.total, summary.trackFiles);
  assert.deepEqual(readLibraryStats(db), stats);

  // 2. /api/v1/queue
  DownloadQueueQueryService.invalidateSnapshots();
  const tQueue = performance.now();
  const queue = await DownloadQueueQueryService.getQueueAsync({ limit: 50, offset: 0 });
  const queueMs = performance.now() - tQueue;
  assert.ok(queueMs < 300, `queue took ${queueMs.toFixed(1)}ms`);
  assert.equal(queue.items.length, 50);
  assert.equal(queue.total, summary.downloadQueue + 2);
  assert.equal(queue.hasMore, true);

  // 3. /api/v1/queue/history
  DownloadQueueQueryService.invalidateSnapshots();
  const tHistory = performance.now();
  const history = DownloadQueueQueryService.getQueueHistory({ limit: 50, offset: 0 });
  const historyMs = performance.now() - tHistory;
  assert.ok(historyMs < 300, `queue/history took ${historyMs.toFixed(1)}ms`);
  assert.equal(history.items.length, 50);
  assert.ok(history.total > 0);

  // 4. /api/v1/artist
  const tArtist = performance.now();
  const artists = ArtistQueryService.listArtists({
    limit: 50,
    offset: 0,
    sort: "name",
    dir: "asc",
    includeDownloadStats: true,
    includeCounts: true,
  });
  const artistMs = performance.now() - tArtist;
  assert.ok(artistMs < 300, `artist took ${artistMs.toFixed(1)}ms`);
  assert.equal(artists.items.length, 50);
  assert.equal(artists.total, summary.monitoredArtists);

  // 5. /api/v1/system/status
  const tStatus = performance.now();
  const health = collectHealthDiagnosticsSnapshot();
  const unmatchedTotal = ProviderArtistIdentityService.countUnmatched();
  const unmatchedList = ProviderArtistIdentityService.listUnmatched({ limit: 50, offset: 0 });
  const statusMs = performance.now() - tStatus;
  assert.ok(statusMs < 300, `system/status took ${statusMs.toFixed(1)}ms`);
  assert.ok(health.version);
  assert.equal(unmatchedTotal, summary.unmatchedProviderArtists);
  assert.equal(unmatchedList.length, 50);

  // 6. /api/v1/track (before and after TrackLibraryIndex)
  const tTrackNoIdx = performance.now();
  const tracksNoIdx = listTracks({ limit: 50, offset: 0, monitored: true, sort: "releaseDate", dir: "DESC" });
  const trackNoIdxMs = performance.now() - tTrackNoIdx;
  assert.ok(trackNoIdxMs < 300, `track (no idx) took ${trackNoIdxMs.toFixed(1)}ms`);
  assert.equal(tracksNoIdx.items.length, 50);
  assert.ok(tracksNoIdx.total > 0);

  TrackLibraryIndexService.rebuild();
  const tTrackIdx = performance.now();
  const tracksIdx = listTracks({ limit: 50, offset: 0, monitored: true, sort: "releaseDate", dir: "DESC" });
  const trackIdxMs = performance.now() - tTrackIdx;
  assert.ok(trackIdxMs < 300, `track (with idx) took ${trackIdxMs.toFixed(1)}ms`);
  assert.equal(tracksIdx.items.length, 50);
  assert.equal(tracksIdx.total, tracksNoIdx.total);
});
