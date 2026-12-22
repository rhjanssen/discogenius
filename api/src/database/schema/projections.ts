import type Database from "better-sqlite3";

export function createArtistTopTrackProjectionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE ArtistTopTracks (
      artist_metadata_id INTEGER NOT NULL,
      track_id INTEGER NOT NULL,
      recording_id INTEGER,
      popularity REAL NOT NULL DEFAULT 0,
      release_date TEXT,
      rank INTEGER NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (artist_metadata_id, track_id),
      UNIQUE (artist_metadata_id, rank),
      FOREIGN KEY(artist_metadata_id) REFERENCES ArtistMetadata(id) ON DELETE CASCADE,
      FOREIGN KEY(track_id) REFERENCES Tracks(id) ON DELETE CASCADE,
      FOREIGN KEY(recording_id) REFERENCES Recordings(id) ON DELETE CASCADE
    );

    CREATE TABLE ArtistTopTrackProjectionState (
      artist_metadata_id INTEGER PRIMARY KEY,
      row_count INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(artist_metadata_id) REFERENCES ArtistMetadata(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_artist_top_tracks_rank
      ON ArtistTopTracks(artist_metadata_id, rank, track_id);
  `);
}

function dropProjectionInvalidationTriggers(
  db: Database.Database,
  prefix: string,
  tables: readonly string[],
): void {
  for (const table of tables) {
    const normalizedTableName = table.replace(/[^A-Za-z0-9_]/g, "").toLowerCase();
    for (const suffix of ["ai", "au", "ad"] as const) {
      db.exec(`DROP TRIGGER IF EXISTS ${prefix}_${normalizedTableName}_${suffix}`);
    }
  }
}

const OBSOLETE_PROJECTION_TRIGGER_TABLES = [
  "Albums",
  "AlbumEditions",
  "AcquisitionPlans",
  "AcquisitionPlanTracks",
  "ProviderItemAudioVariants",
  "TrackFiles",
  "Recordings",
  "Tracks",
  "LibraryAlbums",
  "LibraryEditions",
  "Libraries",
] as const;

/** Nothing ever read this copy of the album list. Its triggers sit on tables that stay, so they go too. */
export function dropAlbumLibraryProjection(db: Database.Database): void {
  for (const prefix of ["trg_album_library_invalidate", "trg_album_library_dirty"]) {
    dropProjectionInvalidationTriggers(db, prefix, OBSOLETE_PROJECTION_TRIGGER_TABLES);
  }
  db.exec(`
    DROP TABLE IF EXISTS AlbumLibraryIndex;
    DROP TABLE IF EXISTS AlbumLibraryProjectionState;
  `);
}

export function syncTrackLibraryProjectionInvalidationTriggers(db: Database.Database): void {
  dropProjectionInvalidationTriggers(
    db,
    "trg_track_library_invalidate",
    OBSOLETE_PROJECTION_TRIGGER_TABLES,
  );
  dropProjectionInvalidationTriggers(
    db,
    "trg_track_library_dirty",
    OBSOLETE_PROJECTION_TRIGGER_TABLES,
  );
  // Only membership changes invalidate TrackLibraryIndex so catalog hydrates
  // never force a rebuild, while monitor/unmonitor immediately falls back to
  // live indexed queries until the next background rebuild.
  for (const table of ["LibraryAlbums", "LibraryEditions"] as const) {
    for (const event of ["INSERT", "DELETE"] as const) {
      const lowerTable = table.toLowerCase();
      const lowerEvent = event.toLowerCase();
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_track_library_invalidate_${lowerTable}_${lowerEvent}
        AFTER ${event} ON ${table}
        BEGIN
          DELETE FROM TrackLibraryProjectionState WHERE singleton_id = 1;
        END;
      `);
    }
  }
}

export function createTrackLibraryProjectionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE TrackLibraryIndex (
      track_id INTEGER PRIMARY KEY,
      album_edition_id INTEGER NOT NULL,
      recording_id INTEGER,
      popularity REAL NOT NULL DEFAULT 0,
      downloaded BOOLEAN NOT NULL DEFAULT 0,
      has_stereo BOOLEAN NOT NULL DEFAULT 0,
      has_spatial BOOLEAN NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(track_id) REFERENCES Tracks(id) ON DELETE CASCADE,
      FOREIGN KEY(album_edition_id) REFERENCES AlbumEditions(id) ON DELETE CASCADE,
      FOREIGN KEY(recording_id) REFERENCES Recordings(id) ON DELETE SET NULL
    );

    CREATE TABLE TrackLibraryProjectionState (
      singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      row_count INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX idx_track_library_popularity
      ON TrackLibraryIndex(popularity DESC, track_id);
    CREATE INDEX idx_track_library_downloaded_popularity
      ON TrackLibraryIndex(downloaded, popularity DESC, track_id);
    CREATE INDEX idx_track_library_stereo_popularity
      ON TrackLibraryIndex(has_stereo, popularity DESC, track_id);
    CREATE INDEX idx_track_library_spatial_popularity
      ON TrackLibraryIndex(has_spatial, popularity DESC, track_id);
  `);

  syncTrackLibraryProjectionInvalidationTriggers(db);

  db.exec(`
    INSERT INTO TrackLibraryProjectionState (singleton_id, row_count, updated_at)
    SELECT 1, 0, CURRENT_TIMESTAMP
    WHERE NOT EXISTS (SELECT 1 FROM Tracks)
      AND NOT EXISTS (SELECT 1 FROM TrackLibraryProjectionState WHERE singleton_id = 1);
  `);
}
