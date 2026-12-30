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
    CREATE INDEX IF NOT EXISTS idx_artist_top_tracks_recording
      ON ArtistTopTracks(recording_id);
  `);
}

function dropTriggers(db: Database.Database, prefix: string): void {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB ?")
    .pluck().all(`${prefix}*`) as string[];
  for (const name of names) db.exec(`DROP TRIGGER "${name}"`);
}

/** Nothing reads these. The triggers of the album list sit on tables that stay, so they go too. */
export function dropUnusedTables(db: Database.Database): void {
  dropTriggers(db, "trg_album_library_");
  db.exec(`
    DROP TABLE IF EXISTS AlbumLibraryIndex;
    DROP TABLE IF EXISTS AlbumLibraryProjectionState;
    DROP TABLE IF EXISTS ArtistReleaseGroupCuration;
  `);
}

/** Editions monitored in an enabled library. */
const MEMBER_EDITIONS_SQL = `
  SELECT library_edition.edition_id
  FROM LibraryEditions library_edition
  JOIN Libraries library ON library.id = library_edition.library_id AND library.enabled = 1
  JOIN AlbumEditions edition ON edition.id = library_edition.edition_id
  JOIN LibraryAlbums library_album
    ON library_album.library_id = library_edition.library_id
   AND library_album.release_group_id = edition.release_group_id`;

const addTracksSql = (editionsSql: string, only = "TRUE") => `
  INSERT OR IGNORE INTO TrackLibraryIndex (track_id, album_edition_id, popularity)
  SELECT track.id, track.album_edition_id, COALESCE(recording.popularity, 0)
  FROM Tracks track
  JOIN Recordings recording ON recording.id = track.recording_id AND recording.is_video = 0
  WHERE ${only} AND track.album_edition_id IN (${editionsSql});`;

const removeTracksSql = (editionsSql: string) => `
  DELETE FROM TrackLibraryIndex
  WHERE album_edition_id IN (${editionsSql} EXCEPT ${MEMBER_EDITIONS_SQL} WHERE library_edition.edition_id IN (${editionsSql}));`;

/**
 * The audio tracks of every monitored edition, with the popularity the list sorts by.
 * Triggers keep it equal to the library, so a page of the track list never has
 * to look at the rest of the catalogue.
 */
function createTrackLibraryTriggers(db: Database.Database): void {
  const members = (condition: string) => `${MEMBER_EDITIONS_SQL} WHERE ${condition}`;
  const groupEditions = (row: "NEW" | "OLD") =>
    `SELECT id FROM AlbumEditions WHERE release_group_id = ${row}.release_group_id`;
  const libraryEditions = "SELECT edition_id FROM LibraryEditions WHERE library_id = NEW.id";
  // Only this track: an upsert's own conflict rule replaces OR IGNORE in the triggers
  // it fires, so a neighbour that is in the index already would fail the upsert.
  const addChangedTrackSql = addTracksSql(
    members("library_edition.edition_id = NEW.album_edition_id"), "track.id = NEW.id",
  );
  db.exec(`
    CREATE TRIGGER trg_track_library_edition_insert AFTER INSERT ON LibraryEditions
    BEGIN ${addTracksSql(members("library_edition.edition_id = NEW.edition_id"))} END;

    CREATE TRIGGER trg_track_library_edition_delete AFTER DELETE ON LibraryEditions
    BEGIN ${removeTracksSql("SELECT OLD.edition_id")} END;

    CREATE TRIGGER trg_track_library_edition_update AFTER UPDATE OF edition_id, library_id ON LibraryEditions
    BEGIN
      ${removeTracksSql("SELECT OLD.edition_id")}
      ${addTracksSql(members("library_edition.edition_id = NEW.edition_id"))}
    END;

    CREATE TRIGGER trg_track_library_album_insert AFTER INSERT ON LibraryAlbums
    BEGIN ${addTracksSql(members(`library_edition.edition_id IN (${groupEditions("NEW")})`))} END;

    CREATE TRIGGER trg_track_library_album_delete AFTER DELETE ON LibraryAlbums
    BEGIN ${removeTracksSql(groupEditions("OLD"))} END;

    CREATE TRIGGER trg_track_library_edition_moved AFTER UPDATE OF release_group_id ON AlbumEditions
    WHEN OLD.release_group_id IS NOT NEW.release_group_id
    BEGIN
      ${removeTracksSql("SELECT NEW.id")}
      ${addTracksSql(members("library_edition.edition_id = NEW.id"))}
    END;

    CREATE TRIGGER trg_track_library_enabled AFTER UPDATE OF enabled ON Libraries
    WHEN OLD.enabled IS NOT NEW.enabled
    BEGIN
      ${removeTracksSql(libraryEditions)}
      ${addTracksSql(members(`library_edition.edition_id IN (${libraryEditions})`))}
    END;

    CREATE TRIGGER trg_track_library_track_insert AFTER INSERT ON Tracks
    WHEN EXISTS (SELECT 1 FROM LibraryEditions WHERE edition_id = NEW.album_edition_id)
    BEGIN ${addChangedTrackSql} END;

    CREATE TRIGGER trg_track_library_track_update AFTER UPDATE OF album_edition_id, recording_id ON Tracks
    WHEN OLD.album_edition_id IS NOT NEW.album_edition_id OR OLD.recording_id IS NOT NEW.recording_id
    BEGIN
      DELETE FROM TrackLibraryIndex WHERE track_id = NEW.id;
      ${addChangedTrackSql}
    END;
  `);
}

export function createTrackLibraryProjectionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE TrackLibraryIndex (
      track_id INTEGER PRIMARY KEY,
      album_edition_id INTEGER NOT NULL,
      popularity REAL NOT NULL DEFAULT 0,
      FOREIGN KEY(track_id) REFERENCES Tracks(id) ON DELETE CASCADE,
      FOREIGN KEY(album_edition_id) REFERENCES AlbumEditions(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_track_library_popularity ON TrackLibraryIndex(popularity DESC, track_id);
    CREATE INDEX idx_track_library_edition ON TrackLibraryIndex(album_edition_id);
  `);
  createTrackLibraryTriggers(db);
}

/**
 * Up to 2.31.0 any change to the library invalidated this index until a
 * background rebuild, and the list then read the whole catalogue instead.
 */
export function ensureTrackLibraryProjection(db: Database.Database): void {
  const installed = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_track_library_edition_insert'")
    .pluck().get() as string | undefined;
  if (installed?.includes("WHERE TRUE")) return;
  db.transaction(() => {
    dropTriggers(db, "trg_track_library_");
    if (installed) {
      // 2.32.0 also listed the videos on an album.
      if (!installed.includes("is_video")) db.exec(`
        DELETE FROM TrackLibraryIndex WHERE track_id IN (
          SELECT track.id FROM Recordings video CROSS JOIN Tracks track ON track.recording_id = video.id
          WHERE video.is_video = 1
        )
      `);
      createTrackLibraryTriggers(db);
      return;
    }
    db.exec(`
      CREATE TEMP TABLE kept_track_popularity AS SELECT track_id AS id, popularity FROM TrackLibraryIndex WHERE popularity > 0;
      DROP TABLE TrackLibraryIndex;
      DROP TABLE IF EXISTS TrackLibraryProjectionState;
    `);
    createTrackLibraryProjectionSchema(db);
    db.exec(`
      ${addTracksSql(MEMBER_EDITIONS_SQL)}
      UPDATE TrackLibraryIndex SET popularity = kept.popularity
      FROM kept_track_popularity kept
      WHERE kept.id = TrackLibraryIndex.track_id AND kept.popularity > TrackLibraryIndex.popularity;
      DROP TABLE temp.kept_track_popularity;
    `);
  })();
}
