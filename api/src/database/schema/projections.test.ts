import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";
import { ensureTrackLibraryProjection } from "./projections.js";

const { tempDir } = prepareActiveSchemaEnv("projections");
const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

test("the upgrade from 2.32.0 takes the videos on albums out of the track index", () => {
  seedCanonicalAlbum(db, {
    artistMbid: "bastille", artistName: "Bastille", releaseGroupMbid: "bad-blood", releaseMbid: "bad-blood-deluxe",
    tracks: [
      { trackMbid: "pompeii", recordingMbid: "pompeii-audio", position: 1 },
      { trackMbid: "pompeii-video", recordingMbid: "pompeii-clip", position: 2 },
    ],
  });
  db.prepare("UPDATE Recordings SET is_video = 1 WHERE mbid = 'pompeii-clip'").run();
  db.exec(`
    DELETE FROM TrackLibraryIndex;
    INSERT INTO TrackLibraryIndex (track_id, album_edition_id) SELECT id, album_edition_id FROM Tracks;
    DROP TRIGGER trg_track_library_edition_insert;
    CREATE TRIGGER trg_track_library_edition_insert AFTER INSERT ON LibraryEditions BEGIN SELECT 1; END;
  `);

  ensureTrackLibraryProjection(db);

  assert.deepEqual(
    db.prepare("SELECT mbid FROM Tracks WHERE id IN (SELECT track_id FROM TrackLibraryIndex)").pluck().all(),
    ["pompeii"],
  );
});

test("a track of a library edition can move to another recording", () => {
  seedCanonicalAlbum(db, {
    artistMbid: "bakermat", artistName: "Bakermat", releaseGroupMbid: "the-ringmaster", releaseMbid: "ringmaster-digital",
    tracks: [
      { trackMbid: "baianá", recordingMbid: "baianá-old", position: 1 },
      { trackMbid: "under-the-sun", recordingMbid: "under-the-sun-audio", position: 2 },
    ],
  });
  db.prepare("INSERT INTO Recordings (mbid, title, popularity) VALUES ('baianá-new', 'Baianá', 7)").run();
  db.exec(`
    INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version)
      SELECT 1, id, 'auto', 1 FROM Albums WHERE mbid = 'the-ringmaster';
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version)
      SELECT 1, id, 'auto', 1 FROM AlbumEditions WHERE mbid = 'ringmaster-digital';
  `);
  const upsert = db.prepare(`
    INSERT INTO Tracks (mbid, release_mbid, recording_mbid, medium_position, position, title)
    VALUES (?, 'ringmaster-digital', ?, 1, ?, 'Song')
    ON CONFLICT(mbid) DO UPDATE SET recording_mbid = excluded.recording_mbid
  `);

  upsert.run("baianá", "baianá-new", 1);
  upsert.run("one-day", "under-the-sun-audio", 3);

  assert.deepEqual(
    db.prepare(`
      SELECT track.mbid, entry.popularity FROM TrackLibraryIndex entry JOIN Tracks track ON track.id = entry.track_id
      WHERE track.release_mbid = 'ringmaster-digital' ORDER BY track.position
    `).raw().all(),
    [["baianá", 7], ["under-the-sun", 0], ["one-day", 0]],
  );
});
