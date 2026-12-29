import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-library-index-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let refreshTrackLibraryPopularity: typeof import("./track-library-index-service.js").refreshTrackLibraryPopularity;

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  ({ refreshTrackLibraryPopularity } = await import("./track-library-index-service.js"));
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("the track library index follows the popularity of the recording", async () => {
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

  const library = db.prepare(`
    SELECT id FROM Libraries WHERE name = 'Stereo'
  `).get() as { id: number };
  db.prepare(`
    INSERT INTO LibraryAlbums (
      library_id, release_group_id, selection_mode, locked, reason, curation_version
    ) VALUES (?, ?, 'auto', 1, 'test', 1)
  `).run(library.id, releaseGroup.id);
  db.prepare(`
    INSERT INTO LibraryEditions (
      library_id, edition_id, selection_mode, reason, curation_version
    ) VALUES (?, ?, 'auto', 'test', 1)
  `).run(library.id, release.id);

  const popularity = () => db.prepare("SELECT popularity FROM TrackLibraryIndex WHERE track_id = ?").pluck().get(track.id);
  assert.equal(popularity(), 42);
  assert.equal(await refreshTrackLibraryPopularity("artist-1"), 0, "nothing changed, nothing written");

  db.prepare("UPDATE Recordings SET popularity = 90 WHERE id = ?").run(recording.id);
  assert.equal(await refreshTrackLibraryPopularity("artist-1"), 1);
  assert.equal(popularity(), 90);
});
