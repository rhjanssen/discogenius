import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { seedSelectedAcquisitionPlan } from "../../test-support/acquisition-plan-fixture.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-library-index-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let refreshTrackLibraryPopularity: typeof import("./track-library-index-service.js").refreshTrackLibraryPopularity;
let refreshCataloguePopularity: typeof import("./track-library-index-service.js").refreshCataloguePopularity;

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  ({ refreshCataloguePopularity, refreshTrackLibraryPopularity } = await import("./track-library-index-service.js"));
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("the track library index keeps the higher popularity of the catalogue and the selected provider track", async () => {
  const { db } = dbModule;

  const artist = db.prepare(`
    INSERT INTO ArtistMetadata (mbid, name)
    VALUES ('artist-1', 'Index Artist')
    RETURNING id
  `).get() as { id: number };
  const releaseGroup = db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title)
    VALUES ('group-1', ?, 'artist-1', 'Index Album')
    RETURNING id
  `).get(artist.id) as { id: number };
  const release = db.prepare(`
    INSERT INTO AlbumEditions (
      mbid, release_group_id, release_group_mbid, artist_metadata_id,
      artist_mbid, title
    ) VALUES ('release-1', ?, 'group-1', ?, 'artist-1', 'Index Album')
    RETURNING id
  `).get(releaseGroup.id, artist.id) as { id: number };
  const recording = db.prepare(`
    INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, popularity)
    VALUES ('recording-1', ?, 'artist-1', 'Index Track', 42)
    RETURNING id
  `).get(artist.id) as { id: number };
  const track = db.prepare(`
    INSERT INTO Tracks (
      mbid, album_edition_id, release_mbid, recording_id, recording_mbid,
      medium_position, position, title
    ) VALUES ('track-1', ?, 'release-1', ?, 'recording-1', 1, 1, 'Index Track')
    RETURNING id
  `).get(release.id, recording.id) as { id: number };

  const providerRelease = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'release', 'provider-release-1', 'Index Album')
    RETURNING id
  `).get() as { id: number };
  const providerTrack = db.prepare(`
    INSERT INTO ProviderItems (
      provider, entity_type, provider_id, title
    ) VALUES ('tidal', 'track', 'provider-track-1', 'Index Track')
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
      provider_track_item_id, provider_edition_member_id, provider_edition_match_id, track_id,
      recording_id, match_state, decision_source, confidence, method,
      matcher_version
    ) VALUES (?, ?, ?, ?, ?, 'accepted', 'automatic', 1, 'test', 1)
    RETURNING id
  `).get(providerTrack.id, member.id, releaseMatch.id, track.id, recording.id) as { id: number };
  const variant = db.prepare(`
    INSERT INTO ProviderItemAudioVariants (
      provider_item_id, variant_key, quality_class, availability
    ) VALUES (?, 'lossless', 'lossless', 'available')
    RETURNING id
  `).get(providerTrack.id) as { id: number };

  const library = db.prepare(`
    SELECT id FROM Libraries WHERE name = 'Stereo'
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 1, 'test', 1)
  `).run(library.id, releaseGroup.id);
  const libraryRelease = db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
    RETURNING id
  `).get(library.id, release.id) as { id: number };
  const plan = seedSelectedAcquisitionPlan(db, { libraryEditionId: libraryRelease.id, provider: 'tidal' }) as { id: number };
  const source = db.prepare(`
    INSERT INTO AcquisitionPlanSources (
      plan_id, provider_edition_match_id, role, sort_order
    ) VALUES (?, ?, 'primary', 0)
    RETURNING id
  `).get(plan.id, releaseMatch.id) as { id: number };
  db.prepare(`
    INSERT INTO AcquisitionPlanTracks (
      plan_id, track_id, source_id, provider_track_match_id,
      provider_audio_variant_id
    ) VALUES (?, ?, ?, ?, ?)
  `).run(plan.id, track.id, source.id, trackMatch.id, variant.id);

  const popularity = () => db.prepare("SELECT popularity FROM TrackLibraryIndex WHERE track_id = ?").pluck().get(track.id);
  assert.equal(popularity(), 42);
  assert.equal(await refreshTrackLibraryPopularity("artist-1"), 0, "nothing changed, nothing written");

  db.prepare("UPDATE ProviderItems SET popularity = 90 WHERE id = ?").run(providerTrack.id);
  assert.equal(await refreshTrackLibraryPopularity("artist-1"), 1);
  assert.equal(popularity(), 90);

  db.prepare("UPDATE ProviderTrackMatches SET match_state = 'rejected' WHERE id = ?").run(trackMatch.id);
  await refreshTrackLibraryPopularity("artist-1");
  assert.equal(popularity(), 42, "a rejected match does not count");
});

test("an artist and an album are as popular as their five best known songs", async () => {
  const { db } = dbModule;
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").pluck().get();
  const seed = (artist: string, popularities: number[]) => {
    const insert = (sql: string, ...values: unknown[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);
    const artistId = insert("INSERT INTO ArtistMetadata (mbid, name, popularity) VALUES (?, ?, 100)", artist, artist);
    const albumId = insert("INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, 'Album')", `${artist}-album`, artistId, artist);
    const editionId = insert("INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, ?, ?, 'Album')",
      `${artist}-edition`, albumId, `${artist}-album`, artistId, artist);
    popularities.forEach((popularity, index) => {
      const song = `${artist}-${index}`;
      const recordingId = insert("INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, popularity) VALUES (?, ?, ?, ?, ?)", song, artistId, artist, song, popularity);
      insert("INSERT INTO Tracks (mbid, album_edition_id, release_mbid, recording_id, recording_mbid, medium_position, position, title) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        song, editionId, `${artist}-edition`, recordingId, song, index + 1, song);
    });
    insert("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, reason, curation_version) VALUES (?, ?, 'auto', 'test', 1)", library, albumId);
    insert("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, reason, curation_version) VALUES (?, ?, 'auto', 'test', 1)", library, editionId);
  };
  const popularity = (table: string, mbid: string) => db.prepare(`SELECT popularity FROM ${table} WHERE mbid = ?`).pluck().get(mbid);
  seed("star", [90, 80, 70, 60, 50, 10, 10]);
  seed("one-hit", [95]);

  db.prepare("INSERT INTO ArtistMetadata (mbid, name, popularity) VALUES ('no-songs', 'No songs here', 100)").run();

  await refreshCataloguePopularity("star");
  assert.equal(popularity("ArtistMetadata", "star"), 70);
  assert.equal(popularity("Albums", "star-album"), 70);
  assert.equal(popularity("ArtistMetadata", "one-hit"), 100, "another artist is left alone");

  await refreshCataloguePopularity();
  assert.equal(popularity("ArtistMetadata", "one-hit"), 19);
  assert.equal(popularity("ArtistMetadata", "no-songs"), null);
  assert.equal(await refreshCataloguePopularity(), 0, "nothing changed, nothing written");
});
