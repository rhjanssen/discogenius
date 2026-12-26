import type Database from "better-sqlite3";

export function ensureExtraFileLookupIndexes(db: Database.Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_metadata_files_canonical_release
      ON MetadataFiles(canonical_release_mbid, file_type)
      WHERE canonical_release_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_lyric_files_canonical_track
      ON LyricFiles(canonical_track_mbid)
      WHERE canonical_track_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_lyric_files_canonical_release_group
      ON LyricFiles(canonical_release_group_mbid)
      WHERE canonical_release_group_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_lyric_files_canonical_release
      ON LyricFiles(canonical_release_mbid)
      WHERE canonical_release_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_extra_files_canonical_release
      ON ExtraFiles(canonical_release_mbid, file_type)
      WHERE canonical_release_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_extra_files_provider
      ON ExtraFiles(provider, provider_entity_type, provider_id)
      WHERE provider_id IS NOT NULL;
  `);
}

export function ensureTrackFileForeignKeyTriggers(db: Database.Database): void {
  const installed = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_trackfiles_canonical_fks_ai'")
    .pluck().get() as string | undefined;
  // Up to 2.32.0 the triggers compared provider ids as CAST(...), which read every item of the provider.
  if (
    installed?.includes("pi.provider_id = NEW.provider_id")
    && installed.includes("NEW.release_group_id IS NULL")
  ) return;
  const missingFkGuard = `
    WHEN (NEW.release_group_id IS NULL AND NEW.canonical_release_group_mbid IS NOT NULL)
      OR (NEW.album_edition_id IS NULL AND NEW.canonical_release_mbid IS NOT NULL)
      OR (NEW.track_id IS NULL AND NEW.canonical_track_mbid IS NOT NULL)
      OR (NEW.recording_id IS NULL AND (
        NEW.canonical_recording_mbid IS NOT NULL
        OR (NEW.file_type = 'video' AND NEW.provider IS NOT NULL AND NEW.provider_id IS NOT NULL)
      ))
  `;
  const body = `
    UPDATE TrackFiles SET
      release_group_id = COALESCE(release_group_id, (SELECT id FROM Albums WHERE mbid = NEW.canonical_release_group_mbid)),
      album_edition_id = COALESCE(album_edition_id, (SELECT id FROM AlbumEditions WHERE mbid = NEW.canonical_release_mbid)),
      track_id = COALESCE(track_id, (SELECT id FROM Tracks WHERE mbid = NEW.canonical_track_mbid)),
      recording_id = COALESCE(
        recording_id,
        (SELECT id FROM Recordings WHERE mbid = NEW.canonical_recording_mbid),
        (SELECT CASE
           WHEN COUNT(DISTINCT video_match.recording_id) = 1
           THEN MAX(video_match.recording_id)
         END
         FROM ProviderItems pi
         JOIN ProviderVideoMatches video_match
           ON video_match.provider_video_item_id = pi.id
          AND video_match.match_state = 'accepted'
         WHERE pi.entity_type = 'video'
           AND NEW.file_type = 'video'
           AND pi.provider = NEW.provider
           AND pi.provider_id = NEW.provider_id)
      )
    WHERE id = NEW.id;
  `;
  db.transaction(() => db.exec(`
    DROP TRIGGER IF EXISTS trg_trackfiles_canonical_fks_ai;
    DROP TRIGGER IF EXISTS trg_trackfiles_canonical_fks_au;
    CREATE TRIGGER trg_trackfiles_canonical_fks_ai
    AFTER INSERT ON TrackFiles
    ${missingFkGuard}
    BEGIN ${body} END;
    CREATE TRIGGER trg_trackfiles_canonical_fks_au
    AFTER UPDATE OF canonical_release_group_mbid, canonical_release_mbid,
                    canonical_track_mbid, canonical_recording_mbid, provider,
                    provider_id, file_type
    ON TrackFiles
    ${missingFkGuard}
    BEGIN ${body} END;
  `))();
}

export function createMetadataIdentitySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE metadata_identity_status (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      status TEXT NOT NULL,
      confidence REAL,
      method TEXT,
      message TEXT,
      data TEXT,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (entity_type, entity_id)
    )
  `);
}

export function createExtraFileSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE MetadataFiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id TEXT NOT NULL,
      track_file_id INTEGER,
      relative_path TEXT NOT NULL,
      file_path TEXT NOT NULL UNIQUE,
      library_root TEXT NOT NULL,
      extension TEXT NOT NULL,
      added DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      hash TEXT,
      consumer TEXT NOT NULL DEFAULT 'Discogenius',
      type TEXT NOT NULL,
      file_type TEXT NOT NULL,
      provider TEXT,
      provider_entity_type TEXT,
      provider_id TEXT,
      library_slot TEXT NOT NULL DEFAULT 'stereo',
      canonical_artist_mbid TEXT,
      canonical_release_group_mbid TEXT,
      canonical_release_mbid TEXT,
      canonical_track_mbid TEXT,
      canonical_recording_mbid TEXT,
      expected_path TEXT,
      needs_rename BOOLEAN NOT NULL DEFAULT 0,
      FOREIGN KEY(track_file_id) REFERENCES TrackFiles(id) ON DELETE SET NULL
    );

    CREATE TABLE LyricFiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id TEXT NOT NULL,
      track_file_id INTEGER,
      relative_path TEXT NOT NULL,
      file_path TEXT NOT NULL UNIQUE,
      library_root TEXT NOT NULL,
      extension TEXT NOT NULL,
      added DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      provider TEXT,
      provider_entity_type TEXT,
      provider_id TEXT,
      library_slot TEXT NOT NULL DEFAULT 'stereo',
      quality TEXT,
      canonical_artist_mbid TEXT,
      canonical_release_group_mbid TEXT,
      canonical_release_mbid TEXT,
      canonical_track_mbid TEXT,
      canonical_recording_mbid TEXT,
      expected_path TEXT,
      needs_rename BOOLEAN NOT NULL DEFAULT 0,
      FOREIGN KEY(track_file_id) REFERENCES TrackFiles(id) ON DELETE SET NULL
    );

    CREATE TABLE ExtraFiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id TEXT NOT NULL,
      track_file_id INTEGER,
      relative_path TEXT NOT NULL,
      file_path TEXT NOT NULL UNIQUE,
      library_root TEXT NOT NULL,
      extension TEXT NOT NULL,
      added DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      file_type TEXT NOT NULL,
      provider TEXT,
      provider_entity_type TEXT,
      provider_id TEXT,
      library_slot TEXT NOT NULL DEFAULT 'stereo',
      canonical_artist_mbid TEXT,
      canonical_release_group_mbid TEXT,
      canonical_release_mbid TEXT,
      canonical_track_mbid TEXT,
      canonical_recording_mbid TEXT,
      expected_path TEXT,
      needs_rename BOOLEAN NOT NULL DEFAULT 0,
      FOREIGN KEY(track_file_id) REFERENCES TrackFiles(id) ON DELETE SET NULL
    );

    CREATE TABLE MetadataFileLibraries (
      metadata_file_id INTEGER NOT NULL,
      library_id INTEGER NOT NULL,
      PRIMARY KEY(metadata_file_id, library_id),
      FOREIGN KEY(metadata_file_id) REFERENCES MetadataFiles(id) ON DELETE CASCADE,
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE
    );

    CREATE TABLE LyricFileLibraries (
      lyric_file_id INTEGER NOT NULL,
      library_id INTEGER NOT NULL,
      PRIMARY KEY(lyric_file_id, library_id),
      FOREIGN KEY(lyric_file_id) REFERENCES LyricFiles(id) ON DELETE CASCADE,
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE
    );

    CREATE TABLE ExtraFileLibraries (
      extra_file_id INTEGER NOT NULL,
      library_id INTEGER NOT NULL,
      PRIMARY KEY(extra_file_id, library_id),
      FOREIGN KEY(extra_file_id) REFERENCES ExtraFiles(id) ON DELETE CASCADE,
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_metadata_files_artist ON MetadataFiles(artist_id, type);
    CREATE INDEX idx_metadata_files_file_type ON MetadataFiles(file_type);
    CREATE INDEX idx_metadata_files_track_file ON MetadataFiles(track_file_id);
    CREATE INDEX idx_metadata_files_provider ON MetadataFiles(provider, provider_entity_type, provider_id);
    CREATE INDEX idx_metadata_files_canonical_release_group ON MetadataFiles(canonical_release_group_mbid, file_type);
    CREATE INDEX idx_metadata_files_canonical_track ON MetadataFiles(canonical_track_mbid, file_type);
    CREATE INDEX idx_metadata_files_canonical_recording ON MetadataFiles(canonical_recording_mbid, file_type);
    CREATE INDEX idx_lyric_files_artist ON LyricFiles(artist_id);
    CREATE INDEX idx_lyric_files_track_file ON LyricFiles(track_file_id);
    CREATE INDEX idx_lyric_files_provider ON LyricFiles(provider, provider_entity_type, provider_id);
    CREATE INDEX idx_lyric_files_recording ON LyricFiles(canonical_recording_mbid);
    CREATE INDEX idx_lyric_files_expected_path ON LyricFiles(expected_path);
    CREATE INDEX idx_extra_files_artist ON ExtraFiles(artist_id, file_type);
    CREATE INDEX idx_extra_files_track_file ON ExtraFiles(track_file_id);
    CREATE INDEX idx_extra_files_canonical_release_group ON ExtraFiles(canonical_release_group_mbid, file_type);
    CREATE INDEX idx_extra_files_canonical_track ON ExtraFiles(canonical_track_mbid, file_type);
    CREATE INDEX idx_extra_files_canonical_recording ON ExtraFiles(canonical_recording_mbid, file_type);
    CREATE INDEX idx_extra_files_expected_path ON ExtraFiles(expected_path);
    CREATE INDEX idx_metadata_files_expected_path ON MetadataFiles(expected_path);
    CREATE INDEX idx_metadata_file_libraries_library ON MetadataFileLibraries(library_id, metadata_file_id);
    CREATE INDEX idx_lyric_file_libraries_library ON LyricFileLibraries(library_id, lyric_file_id);
    CREATE INDEX idx_extra_file_libraries_library ON ExtraFileLibraries(library_id, extra_file_id);
  `);
  ensureExtraFileLookupIndexes(db);
}
