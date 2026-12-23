import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { seedSelectedAcquisitionPlan } from "../test-support/acquisition-plan-fixture.js";
import {
  enableVideoLibraryForTests,
  selectVideoInVideoLibraries,
  seedLibraryArtistMonitoring,
} from "../test-support/active-schema-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-search-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.search.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let searchRouter: typeof import("./search.js").default;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();
  enableVideoLibraryForTests(dbModule.db);
  searchRouter = (await import("./search.js")).default;
});

beforeEach(() => {
  const { db } = dbModule;
  db.prepare("DELETE FROM TrackFiles").run();
  db.prepare("DELETE FROM AcquisitionPlanTracks").run();
  db.prepare("DELETE FROM AcquisitionPlanSources").run();
  // Release the deferred plan reference before its rows go.
  db.prepare("UPDATE LibraryEditions SET preferred_plan_key = NULL").run();
  db.prepare("DELETE FROM AcquisitionPlans").run();
  db.prepare("DELETE FROM LibraryEditions").run();
  db.prepare("DELETE FROM LibraryAlbums").run();
  db.prepare("DELETE FROM LibraryArtists").run();
  db.prepare("DELETE FROM ProviderTrackMatches").run();
  db.prepare("DELETE FROM ProviderVideoMatches").run();
  db.prepare("DELETE FROM ProviderEditionMatches").run();
  db.prepare("DELETE FROM ProviderEditionMembers").run();
  db.prepare("DELETE FROM ProviderItemAudioVariants").run();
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

function getSearchHandler(): (req: any, res: any) => Promise<void> {
  const layer = (searchRouter as any).stack.find((entry: any) => entry.route?.path === "/" && entry.route?.methods?.get);
  assert.ok(layer, "Expected GET / search route");
  return layer.route.stack[0].handle;
}

function insertCanonicalArtist() {
  const artist = dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-mbid', 'Search Artist')
    RETURNING id
  `).get() as { id: number };

  return artist;
}

test("local artist search honors canonical artwork preference", async () => {
  insertCanonicalArtist();
  dbModule.db.prepare(`
    UPDATE ArtistMetadata
    SET images = '[{"coverType":"Poster","url":"https://fanart.example/canonical.jpg"}]'
    WHERE mbid = 'artist-mbid'
  `).run();
  dbModule.db.prepare(`
    UPDATE ArtistMetadata
    SET picture = 'https://provider.example/provider.jpg'
    WHERE mbid = 'artist-mbid'
  `).run();

  const res = createMockResponse();
  await getSearchHandler()({ query: { query: "Search Artist", type: "artists", limit: "10" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results.artists.length, 1);
  assert.match(
    res.body.results.artists[0].imageId,
    /^\/media-cover\/artist-mbid\/poster\.jpg\?source=canonical&rev=[a-f0-9]{16}$/,
  );
});

test("local artist search keeps two MusicBrainz artists that share a name", async () => {
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name, popularity) VALUES
      ('band-mbid', 'Bastille', 90),
      ('alias-mbid', 'Bastille', 10)
  `).run();

seedLibraryArtistMonitoring(dbModule.db, "band-mbid");

  const res = createMockResponse();
  await getSearchHandler()({ query: { query: "Bastille", type: "artists", limit: "10" } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(
    res.body.results.artists.map((artist: { id: string }) => artist.id),
    ["band-mbid", "alias-mbid"],
  );
  assert.equal(res.body.results.artists[0].monitored, true);
});

// Seeds a complete canonical->provider graph: album, edition, recording, track,
// accepted release/track matches, a current selected plan and the typed audio
// variant the plan track points at. Both the track and album search branches
// derive their displayed quality from that variant, so they share this fixture.
function seedCanonicalAlbumGraph() {
  insertCanonicalArtist();

  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES ('rg-mbid', 'artist-mbid', 'Search Album', 'Album', '2024-01-01')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_mbid, artist_mbid, title, status, country, date)
    VALUES ('release-mbid', 'rg-mbid', 'artist-mbid', 'Search Album', 'Official', 'XW', '2024-01-01')
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Recordings (mbid, artist_mbid, title, length_ms, is_video)
    VALUES ('recording-mbid', 'artist-mbid', 'Canonical Track Recording', 181000, 0)
  `).run();
  dbModule.db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, number, title, length_ms)
    VALUES ('track-mbid', 'release-mbid', 'recording-mbid', 1, 1, '1', 'Canonical Search Track', 181000)
  `).run();
  const providerRelease = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', 'provider-album-1', 'Search Album')
    RETURNING id
  `).get() as { id: number };
  const providerTrack = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, explicit, duration_ms
    ) VALUES ('tidal', 'track', 'provider-track-1', 'Canonical Search Track', 1, 181000)
    RETURNING id
  `).get() as { id: number };
  const member = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMembers (
      provider_edition_item_id, member_item_id, medium_position, position
    ) VALUES (?, ?, 1, 1)
    RETURNING id
  `).get(providerRelease.id, providerTrack.id) as { id: number };
  const release = dbModule.db.prepare(`
    SELECT id, release_group_id FROM AlbumEditions WHERE mbid = 'release-mbid'
  `).get() as { id: number; release_group_id: number };
  const track = dbModule.db.prepare(`
    SELECT id, recording_id FROM Tracks WHERE mbid = 'track-mbid'
  `).get() as { id: number; recording_id: number };
  const releaseMatch = dbModule.db.prepare(`
    INSERT INTO ProviderEditionMatches (
      provider_edition_item_id, edition_id, relation, match_state,
      decision_source, confidence, method, matcher_version
    ) VALUES (?, ?, 'exact', 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerRelease.id, release.id) as { id: number };
  const trackMatch = dbModule.db.prepare(`
    INSERT INTO ProviderTrackMatches (
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method,
      matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerTrack.id, member.id, releaseMatch.id, track.id, track.recording_id) as { id: number };
  const variant = dbModule.db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, provider_quality_label,
      availability
    ) VALUES (?, 'hires', 'hires-lossless', 'HIRES_LOSSLESS', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };
  const library = dbModule.db.prepare(`
    SELECT id FROM Libraries WHERE name = 'Stereo'
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, curation_version
    ) VALUES (?, ?, 'auto', 0, 1)
  `).run(library.id, release.release_group_id);
  const libraryRelease = dbModule.db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, curation_version
    ) VALUES (?, ?, 'auto', 1)
    RETURNING id
  `).get(library.id, release.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(dbModule.db, { libraryEditionId: libraryRelease.id, provider: 'tidal' }) as { id: number };
  const source = dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.id) as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id,
      provider_audio_variant_id, source_quality_snapshot
    ) VALUES (?, ?, ?, ?, ?, '{"quality":"HIRES_LOSSLESS"}')
  `).run(plan.id, track.id, source.id, trackMatch.id, variant.id);

  return { release, track, plan, variant };
}

test("local search returns canonical tracks", async () => {
  seedCanonicalAlbumGraph();

  const res = createMockResponse();
  await getSearchHandler()({ query: { query: "Canonical Search", type: "tracks", limit: "10" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results.tracks.length, 1);
  assert.equal(res.body.results.tracks[0].id, "track-mbid");
  assert.equal(res.body.results.tracks[0].quality, "HIRES_LOSSLESS");
  assert.equal(res.body.results.tracks[0].monitored, true);
});

// Regression: the album branch used to COALESCE a retired ProviderItems.quality
// scalar. ProviderItems carries no such column on the active schema, so SQLite
// failed at prepare time and global search answered 500 as soon as any album
// matched. Quality must come from the typed audio variants instead.
test("local album search derives quality from typed audio variants", async () => {
  seedCanonicalAlbumGraph();

  const res = createMockResponse();
  await getSearchHandler()({ query: { query: "Search Album", type: "albums", limit: "10" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results.albums.length, 1);
  assert.equal(res.body.results.albums[0].id, "rg-mbid");
  assert.equal(res.body.results.albums[0].quality, "HIRES_LOSSLESS");
  assert.equal(res.body.results.albums[0].monitored, true);
});

// Guards the whole fan-out on the active schema: every branch has to prepare and
// run, not just the ones a type filter happens to select.
test("local search answers every entity type on the active schema", async () => {
  seedCanonicalAlbumGraph();

  for (const type of ["artists", "albums", "tracks", "videos"]) {
    const res = createMockResponse();
    await getSearchHandler()({ query: { query: "Search", type, limit: "10" } }, res);
    assert.equal(res.statusCode, 200, `type=${type} should not fail`);
  }

  const combined = createMockResponse();
  await getSearchHandler()({ query: { query: "Search", limit: "10" } }, combined);
  assert.equal(combined.statusCode, 200);
  assert.equal(combined.body.results.albums.length, 1);
  assert.equal(combined.body.results.tracks.length, 1);
});

// An empty catalog must answer cleanly rather than throwing on an unmatched branch.
test("local search answers on an empty catalog", async () => {
  for (const type of ["artists", "albums", "tracks", "videos"]) {
    const res = createMockResponse();
    await getSearchHandler()({ query: { query: "Nothing Here At All", type, limit: "10" } }, res);
    assert.equal(res.statusCode, 200, `type=${type} should not fail on an empty catalog`);
  }
});

test("local search returns canonical videos", async () => {
  const artist = insertCanonicalArtist();
  const video = dbModule.db.prepare(`
    INSERT INTO Recordings (
      foreign_recording_id, mbid, artist_metadata_id, artist_mbid, title, length_ms, is_video, metadata_status, release_date, cover_image_id
    ) VALUES ('mb-video-search-1', 'mb-video-search-1', ?, 'artist-mbid', 'Canonical Search Video', 201000, 1, 'musicbrainz', '2023-02-03', 'recording-cover')
    RETURNING id
  `).get(artist.id) as { id: number };
  selectVideoInVideoLibraries(dbModule.db, video.id);

  const providerVideo = dbModule.db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title, video_quality, duration_ms, release_date, cover_id
    ) VALUES ('tidal', 'video', 'provider-video-1', 'Canonical Search Video', 'FHD', 201000, '2023-02-03', 'provider-cover')
    RETURNING id
  `).get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO ProviderVideoMatches (
      provider_video_item_id, recording_id, match_state, decision_source,
      confidence, method, matcher_version
    ) VALUES (?, ?, 'accepted', 'automatic', 1, 'test', 1)
  `).run(providerVideo.id, video.id);

  const res = createMockResponse();
  await getSearchHandler()({ query: { query: "Canonical Search", type: "videos", limit: "10" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results.videos.length, 1);
  assert.equal(res.body.results.videos[0].id, String(video.id));
  assert.equal(res.body.results.videos[0].quality, "FHD");
  assert.equal(res.body.results.videos[0].imageId, `/media-cover/Videos/${video.id}/cover.jpg`);
  assert.equal(res.body.results.videos[0].monitored, true);
});

test("empty-library search calls the catalog once per query, from the remote leg only", async () => {
  const { catalogProviderRegistry } = await import("../services/catalog/index.js");
  const provider = catalogProviderRegistry.getActive();
  const originalSearch = provider.search;
  let catalogCalls = 0;
  provider.search = async () => {
    catalogCalls += 1;
    return {
      artists: [{
        id: "bastille-mbid",
        artistname: "Bastille",
        disambiguation: "British indie pop band",
        Albums: [],
        Images: [],
      }] as any,
      releaseGroups: [],
    };
  };

  try {
    // The search panel sends these two legs for every settled query.
    const local = createMockResponse();
    await getSearchHandler()({ query: { query: "Bastille", type: "artists,albums,tracks,videos", limit: "10" } }, local);
    const remote = createMockResponse();
    await getSearchHandler()({ query: { query: "Bastille", type: "artists,albums", limit: "10", remote: "1", local: "0" } }, remote);

    assert.equal(catalogCalls, 1);
    assert.equal(local.statusCode, 200);
    assert.deepEqual(local.body.results.artists, []);
    assert.equal(remote.statusCode, 200);
    assert.equal(remote.body.results.artists[0].id, "bastille-mbid");
    assert.equal(remote.body.results.artists[0].in_library, false);
  } finally {
    provider.search = originalSearch;
  }
});

test("a catalog outage fails only the remote leg, as 503", async () => {
  const { catalogProviderRegistry } = await import("../services/catalog/index.js");
  const provider = catalogProviderRegistry.getActive();
  const originalSearch = provider.search;
  provider.search = async () => {
    throw new Error("connect ECONNREFUSED");
  };

  try {
    const local = createMockResponse();
    await getSearchHandler()({ query: { query: "Bastille", type: "artists,albums,tracks,videos", limit: "10" } }, local);
    assert.equal(local.statusCode, 200);

    const remote = createMockResponse();
    await getSearchHandler()({ query: { query: "Bastille", type: "artists,albums", limit: "10", remote: "1", local: "0" } }, remote);
    assert.equal(remote.statusCode, 503);
    assert.deepEqual(remote.body, { detail: "The music catalog is unavailable" });
  } finally {
    provider.search = originalSearch;
  }
});

test("artist-filtered album search finds titles whose apostrophes differ from the query", async () => {
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('bastille-mbid', 'Bastille')
  `).run();
dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES ('oph2-mbid', 'bastille-mbid', 'Other People’s Heartache, Pt. 2', 'Album')
  `).run();

  const res = createMockResponse();
  await getSearchHandler()({
    query: {
      query: "Other People's Heartache, Pt. 2",
      type: "albums",
      limit: "10",
      artist: "Bastille",
    },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results.albums.length, 1);
  assert.equal(res.body.results.albums[0].id, "oph2-mbid");
});

test("artist-filtered album search finds an edition title All This Bad Blood", async () => {
  dbModule.db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('bastille-mbid', 'Bastille')
  `).run();
dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type)
    VALUES ('bb-mbid', 'bastille-mbid', 'Bad Blood', 'Album')
  `).run();
  const album = dbModule.db.prepare("SELECT id FROM Albums WHERE mbid = 'bb-mbid'").get() as { id: number };
  dbModule.db.prepare(`
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
    VALUES ('atbb-edition', ?, 'bb-mbid', 'bastille-mbid', 'All This Bad Blood')
  `).run(album.id);

  const res = createMockResponse();
  await getSearchHandler()({
    query: {
      query: "All This Bad Blood",
      type: "albums",
      limit: "10",
      artist: "Bastille",
    },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results.albums.length, 1);
  assert.equal(res.body.results.albums[0].id, "bb-mbid");
  assert.equal(res.body.results.albums[0].name, "Bad Blood");
});

test("a query with the artist and a word of the edition title finds the album", async () => {
  dbModule.db.exec(`
    INSERT INTO ArtistMetadata (mbid, name) VALUES ('bastille-mbid', 'Bastille'), ('bakermat-mbid', 'Bakermat');
    INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES
      ('bb-mbid', 'bastille-mbid', 'Bad Blood', 'Album'),
      ('ww-mbid', 'bastille-mbid', 'Wild World', 'Album'),
      ('blood-mbid', 'bakermat-mbid', 'Bad Blood', 'Single');
    INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title)
      SELECT 'atbb-edition', id, mbid, artist_mbid, 'All This Bad Blood' FROM Albums WHERE mbid = 'bb-mbid';
  `);
  const albumIds = async (query: string) => {
    const res = createMockResponse();
    await getSearchHandler()({ query: { query, type: "albums", limit: "10" } }, res);
    assert.equal(res.statusCode, 200);
    return res.body.results.albums.map((album: { id: string }) => album.id);
  };

  assert.deepEqual(await albumIds("Bastille Blood"), ["bb-mbid"]);
  assert.deepEqual(await albumIds("Bastille This Blood"), ["bb-mbid"]);
  assert.deepEqual(await albumIds("Bastille Pompeii"), []);
});

test("remote artist results answer without per-artist artwork lookups", async () => {
  const { catalogProviderRegistry } = await import("../services/catalog/index.js");
  const { servarrMetadata } = await import("../services/metadata/servarr-metadata.js");
  const provider = catalogProviderRegistry.getActive();
  const originalSearch = provider.search;
  const originalGetArtistInfo = servarrMetadata.getArtistInfo;
  let artworkLookups = 0;
  provider.search = async () => ({
    artists: [
      { id: "11111111-1111-4111-8111-111111111111", artistname: "Bastille", Albums: [], images: [] },
      { id: "22222222-2222-4222-8222-222222222222", artistname: "Bakermat", Albums: [], images: [] },
    ] as any,
    releaseGroups: [],
  });
  // Previously each image-less artist awaited this lookup in series before the response.
  servarrMetadata.getArtistInfo = (() => {
    artworkLookups += 1;
    return new Promise(() => undefined);
  }) as typeof servarrMetadata.getArtistInfo;

  try {
    const res = createMockResponse();
    await getSearchHandler()({ query: { query: "Ba", type: "artists", limit: "10", remote: "1", local: "0" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res.body.results.artists.map((artist: { name: string; imageId: string | null }) => [artist.name, artist.imageId]),
      [["Bastille", null], ["Bakermat", null]],
    );
    assert.equal(artworkLookups, 0);
  } finally {
    provider.search = originalSearch;
    servarrMetadata.getArtistInfo = originalGetArtistInfo;
  }
});

test("remote results mark artists and albums already in the library from one batched lookup", async () => {
  const { catalogProviderRegistry } = await import("../services/catalog/index.js");
  const provider = catalogProviderRegistry.getActive();
  const originalSearch = provider.search;
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('33333333-3333-4333-8333-333333333333', 'Bastille')").run();
  seedLibraryArtistMonitoring(dbModule.db, "33333333-3333-4333-8333-333333333333");
  dbModule.db.prepare(`
    INSERT INTO Albums (mbid, artist_mbid, title) VALUES ('44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333', 'Bad Blood')
  `).run();
  provider.search = async () => ({
    artists: [
      { id: "33333333-3333-4333-8333-333333333333", artistname: "Bastille", Albums: [], images: [] },
      { id: "55555555-5555-4555-8555-555555555555", artistname: "Bastille (alias)", Albums: [], images: [] },
    ] as any,
    releaseGroups: [
      { mbid: "44444444-4444-4444-8444-444444444444", title: "Bad Blood" },
      { mbid: "66666666-6666-4666-8666-666666666666", title: "Wild World" },
    ],
  });

  try {
    const res = createMockResponse();
    await getSearchHandler()({ query: { query: "Bastille", type: "artists,albums", limit: "10", remote: "1", local: "0" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res.body.results.artists.map((row: any) => [row.id, row.in_library, row.monitored]),
      [["33333333-3333-4333-8333-333333333333", true, true], ["55555555-5555-4555-8555-555555555555", false, false]],
    );
    assert.deepEqual(
      res.body.results.albums.map((row: any) => [row.id, row.in_library]),
      [["44444444-4444-4444-8444-444444444444", true], ["66666666-6666-4666-8666-666666666666", false]],
    );
  } finally {
    provider.search = originalSearch;
  }
});

test("an artist who is here for one chosen album can still be added", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('77777777-7777-4777-8777-777777777777', 'Lorde')").run();
  seedLibraryArtistMonitoring(dbModule.db, "77777777-7777-4777-8777-777777777777");
  const search = async () => {
    const res = createMockResponse();
    await getSearchHandler()({ query: { query: "Lorde", type: "artists", limit: "10", remote: "0" } }, res);
    return res.body.results.artists.map((row: any) => [row.name, row.in_library, row.monitored]);
  };
  assert.deepEqual(await search(), [["Lorde", true, true]]);

  dbModule.db.prepare(`
    UPDATE LibraryArtists SET policy = 'none', library_origin = 'album'
    WHERE artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE name = 'Lorde')
  `).run();
  assert.deepEqual(await search(), [["Lorde", true, false]]);
});
