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
  assert.equal(artists.hasMore, true);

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

  // 6. /api/v1/track
  const tTracks = performance.now();
  const tracks = listTracks({ limit: 50, offset: 0, monitored: true, sort: "releaseDate", dir: "DESC" });
  const tracksMs = performance.now() - tTracks;
  assert.ok(tracksMs < 300, `track list took ${tracksMs.toFixed(1)}ms`);
  assert.equal(tracks.items.length, 50);
});

test("readLibraryStats counts only monitored edition tracks and legacy file_class-null audio files", () => {
  const stereoId = (db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number }).id;
  const spatialId = (db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number }).id;
  const prevSpatialEnabled = (db.prepare("SELECT enabled FROM Libraries WHERE id = ?").get(spatialId) as { enabled: number }).enabled;

  db.prepare("UPDATE Libraries SET enabled = 1 WHERE id = ?").run(spatialId);
  try {
    const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('stats-edge-artist', 'Stats Edge') RETURNING id").get() as { id: number };
    const artist2 = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('stats-legacy-artist', 'Stats Legacy') RETURNING id").get() as { id: number };
    const album = db.prepare("INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title) VALUES ('stats-edge-rg', ?, 'stats-edge-artist', 'Stats Edge Album') RETURNING id").get(artist.id) as { id: number };
    const monitoredEd = db.prepare("INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES ('stats-ed-mon', ?, 'stats-edge-rg', 'stats-edge-artist', 'Monitored') RETURNING id").get(album.id) as { id: number };
    const unmonitoredEd = db.prepare("INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES ('stats-ed-unmon', ?, 'stats-edge-rg', 'stats-edge-artist', 'Unmonitored') RETURNING id").get(album.id) as { id: number };
    const rec1 = db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title, is_video) VALUES ('stats-rec-1', 'stats-edge-artist', 'T1', 0) RETURNING id").get() as { id: number };
    const rec2 = db.prepare("INSERT INTO Recordings (mbid, artist_mbid, title, is_video) VALUES ('stats-rec-2', 'stats-edge-artist', 'T2', 0) RETURNING id").get() as { id: number };
    const trk1 = db.prepare("INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES ('stats-trk-1', ?, 'stats-ed-mon', ?, 'stats-rec-1', 1, 1, 'T1') RETURNING id").get(monitoredEd.id, rec1.id) as { id: number };
    db.prepare("INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES ('stats-trk-2', ?, 'stats-ed-unmon', ?, 'stats-rec-2', 1, 1, 'T2')").run(unmonitoredEd.id, rec2.id);

    db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) VALUES (?, ?, 'all')").run(stereoId, artist.id);
    db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) VALUES (?, ?, 'all')").run(stereoId, artist2.id);
    db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(stereoId, album.id);
    db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(stereoId, monitoredEd.id);
    db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(spatialId, album.id);
    db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(spatialId, monitoredEd.id);

    const before = readLibraryStats(db);
    // Stereo has track 1; Spatial does NOT -> album stays incomplete, track 1 stays incomplete.
    db.prepare(`
      INSERT INTO TrackFiles (library_id, artist_metadata_id, album_edition_id, track_id, recording_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class, file_size)
      VALUES (?, ?, ?, ?, ?, 'stereo', '/music/stats-t1.flac', 'stats-t1.flac', '/music', 'stats-t1.flac', '.flac', 'track', 'audio', 100)
    `).run(stereoId, artist.id, monitoredEd.id, trk1.id, rec1.id);
    // Legacy row with file_class IS NULL and file_type = 'track' must still count for artist_downloaded.
    db.prepare(`
      INSERT INTO TrackFiles (library_id, artist_metadata_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class, file_size)
      VALUES (?, ?, 'stereo', '/music/stats-legacy.flac', 'stats-legacy.flac', '/music', 'stats-legacy.flac', '.flac', 'track', NULL, 100)
    `).run(stereoId, artist2.id);

    const after = readLibraryStats(db);
    assert.equal(after.artists.downloaded - before.artists.downloaded, 2);
    assert.equal(after.albums.downloaded - before.albums.downloaded, 0);
    assert.equal(after.tracks.downloaded - before.tracks.downloaded, 0);

    // Completing Spatial marks both the album and its monitored track downloaded (unmonitored sibling edition ignored).
    db.prepare(`
      INSERT INTO TrackFiles (library_id, artist_metadata_id, album_edition_id, track_id, recording_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class, file_size)
      VALUES (?, ?, ?, ?, ?, 'spatial', '/spatial/stats-t1.m4a', 'stats-t1.m4a', '/spatial', 'stats-t1.m4a', '.m4a', 'track', 'audio', 100)
    `).run(spatialId, artist.id, monitoredEd.id, trk1.id, rec1.id);

    const completed = readLibraryStats(db);
    assert.equal(completed.albums.downloaded - before.albums.downloaded, 1);
    assert.equal(completed.tracks.downloaded - before.tracks.downloaded, 1);
  } finally {
    db.prepare("DELETE FROM TrackFiles WHERE relative_path IN ('stats-t1.flac', 'stats-legacy.flac')").run();
    db.prepare("DELETE FROM TrackFiles WHERE relative_path = 'stats-t1.m4a'").run();
    db.prepare("DELETE FROM Albums WHERE mbid = 'stats-edge-rg'").run();
    db.prepare("DELETE FROM Recordings WHERE mbid IN ('stats-rec-1', 'stats-rec-2')").run();
    db.prepare("DELETE FROM ArtistMetadata WHERE mbid IN ('stats-edge-artist', 'stats-legacy-artist')").run();
    db.prepare("UPDATE Libraries SET enabled = ? WHERE id = ?").run(prevSpatialEnabled, spatialId);
  }
});
