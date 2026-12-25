import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { enableVideoLibraryForTests } from "../../../test-support/active-schema-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-refresh-handlers-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let appEvents: typeof import("../app-events.js").appEvents;
let handleRefreshArtist: typeof import("./refresh-handlers.js").handleRefreshArtist;
let RefreshArtistService: typeof import("../../music/refresh-artist-service.js").RefreshArtistService;
let ArtistStatisticsService: typeof import("../../music/artist-statistics-service.js").ArtistStatisticsService;
let MediaSeedService: typeof import("../../music/media-seed-service.js").MediaSeedService;
let handleSeedVideo: typeof import("./refresh-handlers.js").handleSeedVideo;
let dbModule: typeof import("../../../database.js");
let CommandNames: typeof import("../command-names.js").CommandNames;

before(async () => {
  dbModule = await import("../../../database.js");
  dbModule.initDatabase();
  enableVideoLibraryForTests(dbModule.db);
  ({ appEvents } = await import("../app-events.js"));
  ({ handleRefreshArtist, handleSeedVideo } = await import("./refresh-handlers.js"));
  ({ CommandNames } = await import("../command-names.js"));
  ({ RefreshArtistService } = await import("../../music/refresh-artist-service.js"));
  ({ ArtistStatisticsService } = await import("../../music/artist-statistics-service.js"));
  ({ MediaSeedService } = await import("../../music/media-seed-service.js"));
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM ProviderItems").run();
  dbModule.db.prepare("DELETE FROM Recordings").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
  dbModule.db.prepare("DELETE FROM commands").run();
});

after(() => {
  appEvents.removeAllListeners();
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("a refresh is stamped once the services answered, and only when they were asked", async (t) => {
  const { seedLibraryArtistMonitoring } = await import("../../../test-support/active-schema-fixture.js");
  const before = "2001-02-03 04:05:06";
  for (const mbid of ["answered", "failed", "not-asked"]) {
    dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(mbid, mbid);
    seedLibraryArtistMonitoring(dbModule.db, mbid);
  }
  dbModule.db.prepare("UPDATE LibraryArtists SET metadata_last_checked_at = ?").run(before);
  t.mock.method(RefreshArtistService, "refreshArtist", async (artistMbid: string) => ({
    artistMbid, shouldHydrateCatalog: artistMbid !== "not-asked", metadataChanged: false, isNewArtist: false,
  }));
  t.mock.method(RefreshArtistService, "matchArtistProviders", async (artistMbid: string) => {
    if (artistMbid === "failed") throw new Error("provider match failed");
  });
  const refresh = (artistId: string) => handleRefreshArtist(
    { id: 51, name: "RefreshArtist", status: "started", priority: 0, payload: { artistId, artistName: artistId, workflow: "metadata-refresh" } } as any,
    { updateCommandDescription: () => undefined, formatArtistPhaseDescription: (_job: unknown, phase: string) => phase, yieldToEventLoop: async () => undefined } as any,
  );

  await refresh("answered");
  await assert.rejects(refresh("failed"), /provider match failed/);
  await refresh("not-asked");

  const checked = Object.fromEntries((dbModule.db.prepare(`
    SELECT DISTINCT metadata.mbid, membership.metadata_last_checked_at AS at
    FROM LibraryArtists membership JOIN ArtistMetadata metadata ON metadata.id = membership.artist_metadata_id
  `).all() as Array<{ mbid: string; at: string }>).map((row) => [row.mbid, row.at]));
  assert.notEqual(checked.answered, before);
  assert.equal(checked.failed, before);
  assert.equal(checked["not-asked"], before);
});

test("a recurring artist refresh does not mirror unmonitored collaborators' catalogs", async () => {
  const { seedLibraryArtistMonitoring } = await import("../../../test-support/active-schema-fixture.js");
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name, content_hash) VALUES
      ('selected-artist-mbid', 'Selected artist', 'selected-hydrated'),
      ('new-credit-mbid', 'New collaborator', NULL),
      ('known-credit-mbid', 'Known collaborator', 'already-hydrated')
  `).run();
  seedLibraryArtistMonitoring(dbModule.db, "selected-artist-mbid");

  const originalRefresh = RefreshArtistService.refreshArtist;
  const originalRefreshStats = ArtistStatisticsService.refresh;
  const refreshedIds: string[] = [];
  (RefreshArtistService as any).refreshArtist = async (artistId: string) => {
    refreshedIds.push(artistId);
    return {
      artistMbid: artistId,
      shouldHydrateCatalog: true,
      metadataChanged: true,
      isNewArtist: false,
    };
  };
  (ArtistStatisticsService as any).refresh = () => undefined;

  try {
    await handleRefreshArtist({
      id: 60,
      name: "RefreshArtist",
      status: "started",
      priority: 3,
      trigger: 2,
      payload: {
        artistId: "selected-artist-mbid",
        artistName: "Selected artist",
        workflow: "refresh-scan",
        monitorArtist: false,
        hydrateCatalog: true,
        hydrateAlbumTracks: false,
        scanLibrary: true,
        forceUpdate: false,
      },
    } as any, {
      updateCommandDescription: () => undefined,
      formatArtistPhaseDescription: (_job: unknown, phase: string) => phase,
      yieldToEventLoop: async () => undefined,
    } as any);
  } finally {
    (RefreshArtistService as any).refreshArtist = originalRefresh;
    (ArtistStatisticsService as any).refresh = originalRefreshStats;
  }

  assert.deepEqual(refreshedIds, ["selected-artist-mbid"]);

  const childRefreshes = dbModule.db.prepare(`
    SELECT COUNT(*) AS count
    FROM commands
    WHERE name = ? AND ref_id IN ('new-credit-mbid', 'known-credit-mbid')
  `).get(CommandNames.RefreshArtist) as { count: number };
  assert.equal(childRefreshes.count, 0);

});

test("a credited-artist background fill cannot recursively expand", async () => {
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name, content_hash)
    VALUES ('second-hop-mbid', 'Second hop', NULL)
  `).run();

  const originalRefresh = RefreshArtistService.refreshArtist;
  const originalRefreshStats = ArtistStatisticsService.refresh;
  (RefreshArtistService as any).refreshArtist = async () => ({
    artistMbid: "first-hop-mbid",
    shouldHydrateCatalog: true,
    metadataChanged: true,
    isNewArtist: true,
  });
  (ArtistStatisticsService as any).refresh = () => undefined;

  try {
    await handleRefreshArtist({
      id: 61,
      name: "RefreshArtist",
      status: "started",
      priority: -10,
      payload: {
        artistId: "first-hop-mbid",
        artistName: "First hop",
        workflow: "metadata-refresh",
        monitorArtist: false,
        hydrateCatalog: true,
        hydrateAlbumTracks: false,
        scanLibrary: false,
        forceUpdate: false,
      },
    } as any, {
      updateCommandDescription: () => undefined,
      formatArtistPhaseDescription: (_job: unknown, phase: string) => phase,
      yieldToEventLoop: async () => undefined,
    } as any);
  } finally {
    (RefreshArtistService as any).refreshArtist = originalRefresh;
    (ArtistStatisticsService as any).refresh = originalRefreshStats;
  }

  const queuedSecondHop = dbModule.db.prepare(`
    SELECT COUNT(*) AS count
    FROM commands
    WHERE name = ? AND ref_id = 'second-hop-mbid'
  `).get(CommandNames.RefreshArtist) as { count: number };
  assert.equal(queuedSecondHop.count, 0);
});

test("SeedVideo monitors only the requested provider offer when IDs collide", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-mbid', 'Bastille')").run();
  dbModule.db.prepare(`
    INSERT INTO Recordings (
      id, mbid, artist_mbid, title, is_video
    ) VALUES (101, 'tidal-recording', 'artist-mbid', 'Tidal video', 1),
      (102, 'apple-recording', 'artist-mbid', 'Apple video', 1)
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'video', '42', 'Tidal video'),
    ('apple-music', 'video', '42', 'Apple video')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    )
    SELECT id, 101, 'accepted', 'automatic', 1, 'test', 1
    FROM ProviderItems
    WHERE provider = 'tidal' AND entity_type = 'video' AND provider_id = '42'
  `).run();
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    )
    SELECT id, 102, 'accepted', 'automatic', 1, 'test', 1
    FROM ProviderItems
    WHERE provider = 'apple-music' AND entity_type = 'video' AND provider_id = '42'
  `).run();

  const originalSeedVideo = MediaSeedService.seedVideo;
  let receivedProvider: string | undefined;
  (MediaSeedService as any).seedVideo = async (_providerId: string, options: { provider?: string }) => {
    receivedProvider = options.provider;
  };

  try {
    await handleSeedVideo({
      id: 7,
      name: "SeedVideo",
      status: "started",
      payload: {
        providerId: "42",
        provider: "tidal",
        monitorArtist: true,
        monitorVideo: true,
      },
    } as any, {
      updateCommandDescription: () => undefined,
    } as any);
  } finally {
    (MediaSeedService as any).seedVideo = originalSeedVideo;
  }

  assert.equal(receivedProvider, "tidal");
  assert.equal(
    // Selected into the Video Library — that row IS the monitoring statement.
    (dbModule.db.prepare("SELECT COUNT(*) AS n FROM LibraryVideos WHERE video_recording_id = 101")
      .get() as { n: number }).n > 0 ? 1 : 0,
    1,
  );
  assert.equal(
    (dbModule.db.prepare("SELECT COUNT(*) AS n FROM LibraryVideos WHERE video_recording_id = 102")
      .get() as { n: number }).n > 0 ? 1 : 0,
    0,
  );
});

