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
