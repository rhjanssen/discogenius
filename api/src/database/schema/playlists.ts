import type Database from "better-sqlite3";

/**
 * Playlists of a streaming service the user follows, and what was on them last
 * time. Additive; user_version stays 46. The names are what the service says:
 * `recording_id` is the only link to the catalogue.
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
      PRIMARY KEY (playlist_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_recording ON PlaylistTracks(recording_id);
  `);
}
