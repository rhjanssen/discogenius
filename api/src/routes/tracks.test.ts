import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedSelectedAcquisitionPlan } from "../test-support/acquisition-plan-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-tracks-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.tracks.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let tracksRouter: typeof import("./v1/track.js").default;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();
  tracksRouter = (await import("./v1/track.js")).default;
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  db.prepare("DELETE FROM AcquisitionPlanSources").run();
  // Release the deferred plan reference before its rows go.
  db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM ProviderItems").run();
  db.prepare("DELETE FROM Tracks").run();
  db.prepare("DELETE FROM Recordings").run();
  db.prepare("DELETE FROM AlbumEditions").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM Albums").run();
  db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

type MockResponse = {
  statusCode: number;
  body: any;
  status: (code: number) => MockResponse;
  json: (payload: unknown) => MockResponse;
};

function createMockResponse(): MockResponse {
  return {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

function getRouteHandler(pathName: string, method: "get" | "post" | "patch"): (req: any, res: any) => Promise<void> | void {
  const layer = (tracksRouter as any).stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} ${pathName} route`);
  return layer.route.stack[0].handle;
}

function insertCanonicalTrackFixture() {
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Track Artist')
  `).run();
dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES ('rg-mbid', 'artist-mbid', 'Track Album', 'Album', '2024-01-01')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status, country, date)
    VALUES ('release-mbid', 'rg-mbid', 'artist-mbid', 'Track Album', 'Official', 'XW', '2024-01-01')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title, length_ms, is_video)
    VALUES ('recording-mbid', 'artist-mbid', 'Track Recording', 180000, 0)
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES ('track-mbid', 'release-mbid', 'recording-mbid', 1, 1, '1', 'Canonical Track', 180000)
  `).run();
}

function insertLibrarySelection(): { libraryId: number; libraryEditionId: number } {
  const { db } = dbModule;
  const library = db.prepare("SELECT id FROM Libraries WHERE enabled = 1 ORDER BY id LIMIT 1")
    .get() as { id: number };
  const releaseGroup = db.prepare("SELECT id FROM Albums WHERE mbid = 'rg-mbid'")
    .get() as { id: number };
  const release = db.prepare("SELECT id FROM AlbumEditions WHERE mbid = 'release-mbid'")
    .get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'manual', 0, 'route_test', 1)
  `).run(library.id, releaseGroup.id);
  const libraryRelease = db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'manual', 'route_test', 1)
    RETURNING id
  `).get(library.id, release.id) as { id: number };
  return { libraryId: library.id, libraryEditionId: libraryRelease.id };
}

function insertTidalPlan(): { libraryId: number; trackId: number; recordingId: number; releaseGroupId: number; editionId: number } {
  const { db } = dbModule;
  const selection = insertLibrarySelection();
  const release = db.prepare(`
    SELECT id, release_group_id FROM AlbumEditions WHERE mbid = 'release-mbid'
  `).get() as { id: number; release_group_id: number };
  const track = db.prepare(`
    SELECT id, recording_id FROM Tracks WHERE mbid = 'track-mbid'
  `).get() as { id: number; recording_id: number };
  const providerRelease = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', 'tidal-album', 'Track Album')
    RETURNING id
  `).get() as { id: number };
  const providerTrack = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, popularity
    ) VALUES ('tidal', 'track', 'tidal-track', 'Canonical Track', 90)
    RETURNING id
  `).get() as { id: number };
  const member = db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
    RETURNING id
  `).get(providerRelease.id, providerTrack.id) as { id: number };
  const releaseMatch = db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerRelease.id, release.id) as { id: number };
  const trackMatch = db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id,
      track_id, recording_id,
      match_state, decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerTrack.id, member.id, releaseMatch.id, track.id, track.recording_id) as { id: number };
  const variant = db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, provider_quality_label, availability
    ) VALUES (?, 'hires-lossless', 'hires-lossless', 'HIRES_LOSSLESS', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId: selection.libraryEditionId, provider: 'tidal' }) as { id: number };
  const source = db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.id) as { id: number };
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id,
      provider_audio_variant_id, source_quality_snapshot
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(plan.id, track.id, source.id, trackMatch.id, variant.id, JSON.stringify({ quality: "HIRES_LOSSLESS" }));
  return {
    libraryId: selection.libraryId,
    trackId: track.id,
    recordingId: track.recording_id,
    releaseGroupId: release.release_group_id,
    editionId: release.id,
  };
}

test("track routes do not expose album-wide monitor or lock actions", () => {
  const mutatingRoutes = (tracksRouter as any).stack
    .filter((entry: any) => entry.route?.methods?.post || entry.route?.methods?.patch)
    .map((entry: any) => entry.route.path);
  assert.deepEqual(mutatingRoutes, []);
});

test("GET tracks sorts popularity by track evidence instead of artist popularity", async () => {
  const { db } = dbModule;
  db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name, popularity)
    VALUES ('artist-mbid', 'Track Artist', 100)
  `).run();

db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES ('rg-mbid', 'artist-mbid', 'Track Album', 'Album', '2024-01-01')
  `).run();
  db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status, country, date)
    VALUES ('release-mbid', 'rg-mbid', 'artist-mbid', 'Track Album', 'Official', 'XW', '2024-01-01')
  `).run();
  const selection = insertLibrarySelection();
  db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title, length_ms, is_video, popularity)
    VALUES
      ('recording-low', 'artist-mbid', 'Low Track Recording', 180000, 0, 5),
      ('recording-high', 'artist-mbid', 'High Track Recording', 180000, 0, 80)
  `).run();
  db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES
      ('track-low', 'release-mbid', 'recording-low', 1, 1, '1', 'Low Track', 180000),
      ('track-high', 'release-mbid', 'recording-high', 1, 2, '2', 'High Track', 180000)
  `).run();
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
      file_path, relative_path, library_root, filename, extension, file_type, file_class
    )
    SELECT
      (SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'), ?, release.release_group_id, release.id, track.id, track.recording_id,
      '/music/' || track.mbid || '.flac', track.mbid || '.flac', '/music',
      track.mbid || '.flac', '.flac', 'track', 'audio'
    FROM Tracks track
    JOIN AlbumEditions release ON release.id = track.album_edition_id
    WHERE track.mbid IN ('track-low', 'track-high')
  `).run(selection.libraryId);

  const res = createMockResponse();
  await getRouteHandler("/", "get")({
    query: { sort: "popularity", dir: "desc", limit: "10", offset: "0" },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(
    res.body.items.map((track: { id: string }) => track.id),
    ["track-high", "track-low"],
  );
  assert.equal(res.body.items[0].popularity, 80);
});

test("GET tracks filters selected offers and keeps remote quality separate from local files", async () => {
  insertCanonicalTrackFixture();
  const { db } = dbModule;
  const plan = insertTidalPlan();
  db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, library_id, release_group_id, album_edition_id, track_id, recording_id,
      provider, provider_entity_type, provider_id, file_path,
      relative_path, library_root, filename, extension, file_type, quality
    ) VALUES (
      (SELECT id FROM ArtistMetadata WHERE mbid = 'artist-mbid'), ?, ?, ?, ?, ?, 'tidal', 'track', 'tidal-track',
      '/music/Canonical Track.flac', 'Canonical Track.flac', '/music',
      'Canonical Track.flac', '.flac', 'track', 'LOSSLESS'
    )
  `).run(plan.libraryId, plan.releaseGroupId, plan.editionId, plan.trackId, plan.recordingId);

  const selected = createMockResponse();
  await getRouteHandler("/", "get")({
    query: { provider: "tidal", quality_tier: "MAX", limit: "10", offset: "0" },
  }, selected);

  assert.equal(selected.statusCode, 200);
  assert.equal(selected.body.items.length, 1);
  assert.deepEqual(selected.body.items[0].qualityTags, ["HIRES_LOSSLESS", "LOSSLESS"]);
  assert.deepEqual(selected.body.items[0].remoteOffers, [{
    slot: "stereo",
    provider: "tidal",
    providerAlbumId: "tidal-album",
    quality: "HIRES_LOSSLESS",
    matchStatus: "accepted",
    selectedReleaseMbid: "release-mbid",
    providerTrackId: "tidal-track",
    explicit: null,
  }]);
  assert.equal(selected.body.items[0].preview_provider, "tidal");
  assert.equal(selected.body.items[0].preview_provider_track_id, "tidal-track");
  assert.equal(selected.body.items[0].files[0].quality, "LOSSLESS");

  // An audio file in the library: the list describes that file, the track itself still tells what the service offers.
  db.prepare("UPDATE TrackFiles SET file_class = 'audio', provider_item_id = (SELECT id FROM ProviderItems WHERE entity_type = 'track' AND provider_id = 'tidal-track')").run();
  db.prepare("UPDATE ProviderItems SET explicit = 1 WHERE entity_type = 'track' AND provider_id = 'tidal-track'").run();
  const downloaded = createMockResponse();
  await getRouteHandler("/", "get")({ query: { limit: "10", offset: "0" } }, downloaded);
  assert.equal(downloaded.body.items[0].is_downloaded, true);
  assert.equal(downloaded.body.items[0].quality, "LOSSLESS");
  assert.deepEqual(downloaded.body.items[0].qualityTags, ["LOSSLESS"]);
  assert.equal(downloaded.body.items[0].explicit, true);
  assert.deepEqual(downloaded.body.items[0].remoteOffers, []);
  const detail = createMockResponse();
  await getRouteHandler("/:trackId", "get")({ params: { trackId: downloaded.body.items[0].id } }, detail);
  assert.equal(detail.body.remoteOffers[0].quality, "HIRES_LOSSLESS");

  const wrongProvider = createMockResponse();
  await getRouteHandler("/", "get")({
    query: { provider: "apple-music", limit: "10", offset: "0" },
  }, wrongProvider);
  assert.equal(wrongProvider.body.items.length, 0);
});

test("GET monitored tracks pages popularity from the library index, searched or not", async () => {
  insertCanonicalTrackFixture();
  const { db } = dbModule;
  insertTidalPlan();
  db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title, length_ms, is_video, popularity)
    VALUES ('recording-catalog-popular', 'artist-mbid', 'Catalog Popular Recording', 180000, 0, 50)
  `).run();
  db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES ('track-catalog-popular', 'release-mbid', 'recording-catalog-popular', 1, 2, '2', 'Catalog Popular Track', 180000)
  `).run();
  db.prepare("UPDATE Recordings SET popularity = 90 WHERE id = (SELECT recording_id FROM Tracks WHERE mbid = 'track-mbid')").run();
  const { refreshTrackLibraryPopularity } = await import("../services/music/track-library-index-service.js");
  await refreshTrackLibraryPopularity('artist-mbid');

  try {
    const pageIds = async (dir: string, offset: string, search?: string) => {
      const res = createMockResponse();
      await getRouteHandler("/", "get")({
        query: { monitored: "true", sort: "popularity", dir, limit: "1", offset, search },
      }, res);
      assert.equal(res.statusCode, 200);
      return res.body.items.map((track: { id: string; popularity: number }) => [track.id, track.popularity]);
    };

    assert.deepEqual(
      [...await pageIds("desc", "0"), ...await pageIds("desc", "1")],
      [["track-mbid", 90], ["track-catalog-popular", 50]],
    );
    assert.deepEqual(
      [...await pageIds("asc", "0"), ...await pageIds("asc", "1")],
      [["track-catalog-popular", 50], ["track-mbid", 90]],
    );
    assert.deepEqual(await pageIds("desc", "0", "catalog pop"), [["track-catalog-popular", 50]]);
    assert.deepEqual(await pageIds("desc", "1", "track"), [["track-catalog-popular", 50]], "a word both have");
    assert.deepEqual(await pageIds("desc", "0", "nothing"), []);
  } finally {
    db.prepare("DELETE FROM TrackLibraryIndex").run();
  }
});
