import type Database from "better-sqlite3";

/**
 * Playlists of a streaming service the user follows, and what was on them last
 * time. Additive; user_version stays 46. The names are what the service says:
 * `recording_id` is the only link to the catalogue. `requested` is what was
 * asked for or looked up by itself, so music you remove afterwards is not asked for again.
 */
export function createPlaylistSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS Playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('playlist', 'mix', 'favorite-tracks')),
      list_id TEXT NOT NULL,
      title TEXT NOT NULL,
      image TEXT,
      file_path TEXT,
      synced_at DATETIME,
      sync_error TEXT,
      download_mode TEXT NOT NULL DEFAULT 'off' CHECK(download_mode IN ('off', 'tracks', 'albums', 'artists')),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(provider, category, list_id)
    );
    CREATE TABLE IF NOT EXISTS PlaylistTracks (
      playlist_id INTEGER NOT NULL REFERENCES Playlists(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      provider_track_id TEXT NOT NULL,
      title TEXT NOT NULL,
      artist_name TEXT NOT NULL,
      artist_provider_id TEXT NOT NULL,
      album_title TEXT NOT NULL,
      isrc TEXT,
      duration INTEGER NOT NULL,
      recording_id INTEGER REFERENCES Recordings(id) ON DELETE SET NULL,
      requested TEXT CHECK(requested IN ('track', 'artist')),
      cover TEXT,
      PRIMARY KEY (playlist_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_recording ON PlaylistTracks(recording_id);
  `);
  const addColumn = (table: string, column: string, definition: string) => {
    const known = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
    if (!known) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  const playlists = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'Playlists'").pluck().get() as string;
  if (!playlists.includes("'albums'")) {
    // SQLite cannot change a CHECK, only leave its column behind.
    db.transaction(() => {
      addColumn("Playlists", "download_mode", "TEXT NOT NULL DEFAULT 'off'");
      db.exec(`
        ALTER TABLE Playlists RENAME COLUMN download_mode TO previous_download_mode;
        ALTER TABLE Playlists ADD COLUMN download_mode TEXT NOT NULL DEFAULT 'off' CHECK(download_mode IN ('off', 'tracks', 'albums', 'artists'));
        UPDATE Playlists SET download_mode = previous_download_mode;
        ALTER TABLE Playlists DROP COLUMN previous_download_mode;
      `);
    })();
  }
  addColumn("PlaylistTracks", "requested", "TEXT CHECK(requested IN ('track', 'artist'))");
  addColumn("PlaylistTracks", "cover", "TEXT");
}
