import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createPlaylistSchema } from "./playlists.js";

test("a database that knew two ways to download keeps its choices and learns the third", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE Recordings (id INTEGER PRIMARY KEY)");
  createPlaylistSchema(db);
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'Playlists'").get() as { sql: string };
  db.exec(`DROP TABLE Playlists; ${sql.replace("'albums', ", "")}`);
  db.exec(`INSERT INTO Playlists (provider, category, list_id, title, download_mode) VALUES ('tidal', 'mix', '1', 'Mix', 'artists');
    INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration) VALUES (1, 1, 't', 'Song', 'Artist', 'a', 'Album', 300)`);
  assert.throws(() => db.exec("UPDATE Playlists SET download_mode = 'albums'"));

  createPlaylistSchema(db);
  createPlaylistSchema(db);
  assert.equal(db.prepare("SELECT download_mode FROM Playlists").pluck().get(), "artists");
  assert.equal(db.prepare("SELECT COUNT(*) FROM PlaylistTracks").pluck().get(), 1);
  db.exec("UPDATE Playlists SET download_mode = 'albums'");
  assert.throws(() => db.exec("UPDATE Playlists SET download_mode = 'everything'"));
  db.close();
});
