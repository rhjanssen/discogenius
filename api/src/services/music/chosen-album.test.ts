import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
  resetActiveSchemaRows,
} from "../../test-support/active-schema-fixture.js";
import { seedArtistWithTidalEditions } from "../../test-support/tidal-editions-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("chosen-album");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));
const { AlbumCommandService } = await import("./album-command-service.js");
const { CurationService } = await import("./curation-service.js");
const { applyArtistMonitoringState, updateArtistLibraryState } = await import("./artist-monitoring.js");
const { setArtistLibraryPolicy } = await import("./managed-artists.js");
const { RefreshArtistService } = await import("./refresh-artist-service.js");
const { LibraryReleaseSelectionService } = await import("./library-release-selection-service.js");
const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
const { albumDecisionView } = await import("./library-user-decisions.js");
const { catalogProviderRegistry } = await import("../catalog/index.js");
const { VARIOUS_ARTISTS_MBID } = await import("../metadata/various-artists.js");
const { streamingProviderManager } = await import("../providers/index.js");

const ARTIST = "0a000000-0000-4000-8000-000000000001";
const ALL = { kind: "all-audio-libraries" } as const;
const artistMetadataId = 1;

beforeEach(() => {
  resetActiveSchemaRows(db);
  db.prepare("DELETE FROM LibraryUserExclusions").run();
  db.prepare("DELETE FROM commands").run();
  seedArtistWithTidalEditions(db, ARTIST, [101, 102, 103]);
});

const memberships = () => db.prepare(
  "SELECT DISTINCT policy FROM LibraryArtists WHERE artist_metadata_id = ?",
).pluck().all(artistMetadataId);
const monitoredEditions = () => db.prepare(
  "SELECT DISTINCT edition_id FROM LibraryEditions ORDER BY edition_id",
).pluck().all();
const monitoredAlbums = () => db.prepare(
  "SELECT DISTINCT release_group_id FROM LibraryAlbums ORDER BY release_group_id",
).pluck().all();
const monitoredVideos = () => db.prepare("SELECT COUNT(*) FROM LibraryVideos").pluck().get();
const topTrackEditions = () => db.prepare(`
  SELECT DISTINCT track.album_edition_id FROM ArtistTopTracks top JOIN Tracks track ON track.id = top.track_id
`).pluck().all();
const queuedIntakes = () => (db.prepare(
  "SELECT payload FROM commands WHERE name = 'RefreshArtist'",
).pluck().all() as string[]).map((payload) => JSON.parse(payload)).map(({ artistId, workflow }) => ({ artistId, workflow }));

const chooseAlbum = (albumMbid: string) => AlbumCommandService.setAlbumMonitored(albumMbid, true, ALL);

test("monitoring one album of an unfollowed artist brings in that album only", async () => {
  await chooseAlbum("group-2");
  assert.deepEqual(memberships(), ["none"]);
  assert.deepEqual(queuedIntakes(), [{ artistId: ARTIST, workflow: "monitoring-intake" }]);

  db.prepare("INSERT INTO Recordings (id, mbid, title, artist_mbid, is_video) VALUES (900, 'video', 'Pompeii', ?, 1)").run(ARTIST);
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [102]);
  assert.deepEqual(monitoredAlbums(), [2]);
  assert.equal(monitoredVideos(), 0);
  assert.deepEqual(topTrackEditions(), [102]);

  applyArtistMonitoringState(ARTIST, true);
  await CurationService.processAll(ARTIST);
  assert.equal(monitoredVideos(), 1);
});

const leftOutBy = {
  "the release types": () => db.prepare("UPDATE Albums SET primary_type = 'Other' WHERE id = 2").run(),
  "another album with the same song": () => {
    db.prepare("UPDATE Tracks SET recording_id = 101, recording_mbid = 'recording-101' WHERE id = 102").run();
    db.prepare("UPDATE ProviderTrackMatches SET recording_id = 101 WHERE track_id = 102").run();
    db.prepare("UPDATE Albums SET primary_type = 'Single' WHERE id = 2").run();
  },
};
for (const [reason, leaveOut] of Object.entries(leftOutBy)) {
  test(`choosing an album of a followed artist that ${reason} left out fetches it now`, async () => {
    applyArtistMonitoringState(ARTIST, true);
    leaveOut();
    await CurationService.processAll(ARTIST);
    assert.deepEqual(monitoredEditions(), [101, 103]);
    db.prepare("DELETE FROM commands").run();

    const added = await AlbumCommandService.addAlbum("group-2", true);
    assert.deepEqual([added.success, added.commandIds], [true, []]);
    const queued = db.prepare("SELECT name, ref_id, payload FROM commands").all() as Array<{ name: string; ref_id: string; payload: string }>;
    assert.deepEqual(
      queued.map(({ name, ref_id, payload }) => [name, ref_id, JSON.parse(payload).workflow]),
      [["CurateArtist", ARTIST, "monitoring-intake"]],
    );
    await CurationService.processAll(ARTIST);
    assert.deepEqual(monitoredEditions(), [101, 102, 103]);
  });
}

test("downloading an album the catalogue does not hold yet looks it up first", async () => {
  const album = "0b000000-0000-4000-8000-000000000009";
  const original = servarrMetadata.syncReleaseGroup;
  servarrMetadata.syncReleaseGroup = (async (mbid: string) => {
    db.prepare(`
      INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type)
      VALUES (90, ?, 1, ?, 'Days Are Gone', 'Album')
    `).run(mbid, ARTIST);
  }) as unknown as typeof original;
  try {
    assert.equal((await AlbumCommandService.addAlbum(album, true)).success, true);
  } finally {
    servarrMetadata.syncReleaseGroup = original;
  }
  assert.deepEqual(monitoredAlbums(), [90]);
  assert.deepEqual(queuedIntakes(), [{ artistId: ARTIST, workflow: "monitoring-intake" }]);
});

test("a chosen album outside the release type filter still gets its edition", async () => {
  db.prepare("UPDATE Albums SET primary_type = 'Other' WHERE id = 2").run();
  await chooseAlbum("group-2");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [102]);
});

test("choosing an edition of an unfollowed artist adds the artist without following them", () => {
  const libraryId = db.prepare(
    "SELECT id FROM Libraries WHERE enabled = 1 AND name = 'Stereo'",
  ).pluck().get() as number;
  new LibraryReleaseSelectionService(db).selectRelease({
    releaseGroupMbid: "group-2", libraryId, editionId: 102,
  });
  assert.deepEqual(memberships(), ["none"]);
  assert.deepEqual(queuedIntakes(), [{ artistId: ARTIST, workflow: "monitoring-intake" }]);
});

test("refreshing the artist of a chosen album does not start following them", async () => {
  await chooseAlbum("group-2");
  const original = servarrMetadata.syncArtist;
  servarrMetadata.syncArtist = (async () => ({ artistname: "Bastille" })) as unknown as typeof original;
  try {
    await RefreshArtistService.upsertMusicBrainzArtist(ARTIST, { monitorArtist: true });
  } finally {
    servarrMetadata.syncArtist = original;
  }
  assert.deepEqual(memberships(), ["none"]);
});

test("following the artist of a chosen album later brings in the rest", async () => {
  await chooseAlbum("group-2");
  applyArtistMonitoringState(ARTIST, true);
  assert.deepEqual(memberships(), ["all"]);
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [101, 102, 103]);
});

test("switching the artist to all releases fetches them without waiting for the next cycle", async () => {
  await chooseAlbum("group-2");
  db.prepare("DELETE FROM commands").run();
  await updateArtistLibraryState({ artistId: ARTIST, policy: "all" });
  assert.deepEqual(memberships(), ["all"]);
  assert.deepEqual(queuedIntakes(), [{ artistId: ARTIST, workflow: "monitoring-intake" }]);
});

test("following an artist who is only paused in one library fetches the rest at once", async () => {
  applyArtistMonitoringState(ARTIST, true);
  db.prepare("UPDATE LibraryArtists SET policy = 'none' WHERE library_id = (SELECT MIN(library_id) FROM LibraryArtists)").run();
  assert.deepEqual(memberships().sort(), ["all", "none"]);
  await updateArtistLibraryState({ artistId: ARTIST, policy: "all" });
  assert.deepEqual(queuedIntakes(), [{ artistId: ARTIST, workflow: "monitoring-intake" }]);
});

test("the artist leaves with the last chosen album, not before", async () => {
  await chooseAlbum("group-1");
  await chooseAlbum("group-2");
  await AlbumCommandService.setAlbumMonitored("group-1", false, ALL);
  assert.deepEqual(memberships(), ["none"]);
  await AlbumCommandService.setAlbumMonitored("group-2", false, ALL);
  assert.deepEqual(memberships(), []);
});

test("a paused artist keeps every album when a new one is chosen", async () => {
  applyArtistMonitoringState(ARTIST, true);
  db.prepare(`
    INSERT INTO LibraryUserExclusions (library_id, release_group_id)
    SELECT id, 3 FROM Libraries
  `).run();
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [101, 102]);
  setArtistLibraryPolicy(artistMetadataId, "none");

  await chooseAlbum("group-3");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [101, 102, 103]);

  for (const album of ["group-1", "group-2", "group-3"]) {
    await AlbumCommandService.setAlbumMonitored(album, false, ALL);
  }
  assert.deepEqual(memberships(), ["none"], "the user paused this artist, so they stay");
});

test("nothing is fetched for an artist the user stopped following, except the chosen albums", async () => {
  const { DownloadMissingService } = await import("./download-missing-service.js");
  const waiting = async () => {
    await DownloadMissingService.queueMonitoredItems();
    return db.prepare("SELECT DISTINCT edition_id FROM DownloadQueue ORDER BY edition_id").pluck().all();
  };
  applyArtistMonitoringState(ARTIST, true);
  await CurationService.processAll(ARTIST);
  assert.deepEqual(await waiting(), [101, 102, 103]);

  applyArtistMonitoringState(ARTIST, false);
  assert.deepEqual(await waiting(), []);
  assert.deepEqual(monitoredEditions(), [101, 102, 103]);

  await chooseAlbum("group-2");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(await waiting(), [102]);
});

test("only new releases: what is here stays, what came out before stays away, what comes out now is added", async () => {
  applyArtistMonitoringState(ARTIST, true);
  setArtistLibraryPolicy(artistMetadataId, "new");
  db.prepare("UPDATE LibraryArtists SET added_at = '2020-06-01 12:00:00'").run();
  db.prepare("UPDATE Albums SET first_release_date = '2015' WHERE id IN (1, 2)").run();
  db.prepare("UPDATE Albums SET first_release_date = '2021-03-04' WHERE id = 3").run();
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [103]);

  setArtistLibraryPolicy(artistMetadataId, "all");
  db.prepare("INSERT INTO LibraryUserExclusions (library_id, release_group_id) SELECT id, 2 FROM Libraries").run();
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [101, 103]);
  db.prepare("DELETE FROM LibraryUserExclusions").run();
  setArtistLibraryPolicy(artistMetadataId, "new");
  await CurationService.processAll(ARTIST);
  assert.deepEqual(monitoredEditions(), [101, 103]);
});

test("an album that is not in the catalogue yet is fetched and monitored", async () => {
  const unknown = "0b000000-0000-4000-8000-000000000009";
  const originalGetActive = catalogProviderRegistry.getActive;
  const originalSync = servarrMetadata.syncReleaseGroup;
  catalogProviderRegistry.getActive = () => ({
    id: "servarr-metadata",
    getReleaseGroup: async () => ({ artistid: ARTIST }),
  }) as never;
  servarrMetadata.syncReleaseGroup = (async () => {
    db.prepare(`
      INSERT OR IGNORE INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type)
      VALUES (9, ?, 1, ?, 'Found by search', 'Album')
    `).run(unknown, ARTIST);
  }) as unknown as typeof originalSync;
  try {
    assert.equal((await chooseAlbum(unknown)).success, true);
  } finally {
    catalogProviderRegistry.getActive = originalGetActive;
    servarrMetadata.syncReleaseGroup = originalSync;
  }
  assert.deepEqual(monitoredAlbums(), [9]);
  assert.deepEqual(memberships(), ["none"]);
});

test("back to automatic is decided in the background, and only for a followed artist", async () => {
  await chooseAlbum("group-1");
  assert.deepEqual(albumDecisionView(db, "group-1"), { label: "Chosen by you", action: null });
  await AlbumCommandService.revertAlbumToAutomatic("group-1");
  assert.deepEqual(albumDecisionView(db, "group-1"), { label: "Chosen by you", action: null }, "nothing else decides on it");

  applyArtistMonitoringState(ARTIST, true);
  assert.equal(albumDecisionView(db, "group-1").action, "back_to_automatic");
  db.prepare("DELETE FROM commands").run();
  assert.equal((await AlbumCommandService.revertAlbumToAutomatic("group-1")).success, true);
  assert.notEqual(albumDecisionView(db, "group-1").label, "Chosen by you");
  assert.deepEqual(
    db.prepare("SELECT name, ref_id FROM commands").all(), [{ name: "CurateArtist", ref_id: ARTIST }],
  );
  db.prepare("UPDATE commands SET status = 'started'").run();
  await AlbumCommandService.revertAlbumToAutomatic("group-1");
  assert.equal(db.prepare("SELECT COUNT(*) FROM commands").pluck().get(), 2, "a curation that already started may have missed this");

  await chooseAlbum("group-2");
  db.prepare("UPDATE LibraryArtists SET policy = 'none'").run();
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (60, 'guest', 'Guest')").run();
  db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) SELECT id, 60, 'all' FROM Libraries").run();
  db.prepare("INSERT INTO TrackArtistCredits (track_id, ordinal, artist_id, credited_name, join_phrase) VALUES (102, 1, 60, 'Guest', '')").run();
  assert.equal(albumDecisionView(db, "group-2").action, null, "the library follows only the guest's own albums");
  db.prepare("UPDATE LibraryArtists SET credited_scope = 'release_and_track_credit' WHERE artist_metadata_id = 60").run();
  assert.equal(albumDecisionView(db, "group-2").action, "back_to_automatic");
});

test("a chosen compilation by Various Artists is matched by title, without its other albums", async () => {
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (50, ?, 'Various Artists')").run(VARIOUS_ARTISTS_MBID);
  for (const [id, title] of [[51, "Trainspotting"], [52, "Now 100"]] as const) {
    db.prepare(`
      INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title, primary_type, secondary_types, first_release_date)
      VALUES (?, ?, 50, ?, ?, 'Album', '["Compilation"]', '1996-02-19')
    `).run(id, `va-${id}`, VARIOUS_ARTISTS_MBID, title);
    db.prepare(`
      INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title, status, date, media_count, track_count)
      VALUES (?, ?, ?, ?, ?, ?, 'Official', '1996-02-19', 1, 2)
    `).run(id, `va-edition-${id}`, id, `va-${id}`, VARIOUS_ARTISTS_MBID, title);
    for (const position of [1, 2]) {
      const key = id * 10 + position;
      db.prepare("INSERT INTO Recordings (id, mbid, title, length_ms) VALUES (?, ?, ?, 200000)")
        .run(key, `va-recording-${key}`, `Song ${key}`);
      db.prepare(`
        INSERT INTO Tracks (id, mbid, album_edition_id, recording_id, recording_mbid, release_mbid, medium_position, position, title, length_ms)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 200000)
      `).run(key, `va-track-${key}`, id, key, `va-recording-${key}`, `va-edition-${id}`, position, `Song ${key}`);
    }
  }
  await chooseAlbum("va-51");
  applyArtistMonitoringState(VARIOUS_ARTISTS_MBID, true);
  assert.equal((await updateArtistLibraryState({ artistId: VARIOUS_ARTISTS_MBID, policy: "all" })).ok, false);
  assert.equal((await updateArtistLibraryState({ artistId: VARIOUS_ARTISTS_MBID, policy: "none" })).ok, true);
  assert.deepEqual(
    db.prepare("SELECT DISTINCT policy FROM LibraryArtists WHERE artist_metadata_id = 50").pluck().all(), ["none"],
    "the artist itself cannot be followed",
  );
  assert.deepEqual(queuedIntakes(), [{ artistId: VARIOUS_ARTISTS_MBID, workflow: "monitoring-intake" }]);

  const searched: string[] = [];
  const hydrated: string[][] = [];
  const album = {
    providerId: "va-offer", title: "Trainspotting", artist: { providerId: "va", name: "Various Artists" },
    releaseDate: "1996-02-19", trackCount: 2, volumeCount: 1, type: "COMPILATION", quality: "LOSSLESS",
  };
  const fail = (what: string) => async () => { throw new Error(`${what} must not be asked for Various Artists`); };
  const provider = {
    id: "tidal", name: "TIDAL", capabilities: { musicVideos: true },
    getAuthStatus: async () => ({ connected: true, remoteCatalogAvailable: true }),
    search: fail("an artist search"), getArtist: fail("an artist"), getArtistAlbums: fail("a discography"),
    getArtistVideos: fail("videos"),
    searchReleaseGroup: async (query: { releaseGroupTitle: string }) => { searched.push(query.releaseGroupTitle); return [album]; },
    getAlbum: async () => album,
    getAlbumTracks: async () => [1, 2].map((position) => ({
      providerId: `va-offer-${position}`, title: `Song ${510 + position}`, trackNumber: position, volumeNumber: 1,
      duration: 200, artist: { providerId: `a${position}`, name: `Artist ${position}` }, album, quality: "LOSSLESS",
    })),
  };
  const manager = streamingProviderManager as unknown as Record<string, unknown>;
  const originals = { all: manager.getAllStreamingProviders, main: manager.getDefaultStreamingProvider };
  const originalHydrate = servarrMetadata.syncArtistReleaseGroups;
  manager.getAllStreamingProviders = () => [provider];
  manager.getDefaultStreamingProvider = () => provider;
  servarrMetadata.syncArtistReleaseGroups = (async (_artist: string, albums: string[]) => { hydrated.push(albums); }) as never;
  try {
    await RefreshArtistService.refreshArtist(VARIOUS_ARTISTS_MBID, { forceUpdate: true });
    await RefreshArtistService.matchArtistProviders(VARIOUS_ARTISTS_MBID, VARIOUS_ARTISTS_MBID, { forceUpdate: true }, true);
    await CurationService.processAll(VARIOUS_ARTISTS_MBID);
  } finally {
    manager.getAllStreamingProviders = originals.all;
    manager.getDefaultStreamingProvider = originals.main;
    servarrMetadata.syncArtistReleaseGroups = originalHydrate;
  }

  assert.deepEqual(hydrated, [["va-51"]]);
  assert.deepEqual([...new Set(searched)], ["Trainspotting"]);
  assert.deepEqual(monitoredEditions(), [51]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM SelectedAcquisitionPlans WHERE edition_id = 51").pluck().get(), 1);

  await AlbumCommandService.setAlbumMonitored("va-51", false, ALL);
  assert.deepEqual(db.prepare("SELECT 1 FROM LibraryArtists WHERE artist_metadata_id = 50").all(), []);
});
