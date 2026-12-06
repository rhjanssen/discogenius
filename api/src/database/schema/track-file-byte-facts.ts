import type Database from "better-sqlite3";

export const TRACK_FILE_REPLAYGAIN_COLUMNS = [
  "replaygain_track_gain",
  "replaygain_track_peak",
  "replaygain_album_gain",
  "replaygain_album_peak",
] as const;

/**
 * Facts measured from a file's bytes. They are void when the bytes are
 * replaced. `flac_level8_checked` = 1 once the FLAC was re-encoded at level 8,
 * or a trial encode showed the saving is below the threshold. `lyrics_state`
 * is the lyrics settings key the lyrics reconcile last applied to the file.
 */
const BYTE_FACT_COLUMNS = [...TRACK_FILE_REPLAYGAIN_COLUMNS, "flac_level8_checked", "lyrics_state"] as const;

/**
 * Stereo track files "Always store lossless audio as FLAC" converts: ALAC by
 * codec, WAV/AIFF/WavPack/APE by extension. The same text is the partial
 * index predicate, so the pass reads the index, not TrackFiles.
 */
export const LOSSLESS_SOURCE_PENDING_SQL = `file_type = 'track' AND library_slot = 'stereo'
  AND (codec IN ('ALAC', 'alac') OR LOWER(extension) IN ('wav', 'aif', 'aiff', 'wv', 'ape'))`;

/** FLAC track files no level-8 trial encode has looked at yet. Partial index predicate. */
export const FLAC_LEVEL8_PENDING_SQL = `flac_level8_checked IS NULL AND codec IN ('FLAC', 'flac')
  AND file_type = 'track' AND library_slot = 'stereo'`;

/**
 * Measured facts on TrackFiles. Additive columns, no user_version bump. The
 * partial indexes keep the library passes' "still to do" lookups off a
 * TrackFiles scan. Idempotent.
 */
export function migrateTrackFileByteFacts(db: Database.Database): void {
  const hasTrackFiles = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'TrackFiles'").get(),
  );
  if (!hasTrackFiles) return;
  const columns = new Set(
    (db.prepare("PRAGMA table_info(TrackFiles)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  for (const column of TRACK_FILE_REPLAYGAIN_COLUMNS) {
    if (!columns.has(column)) db.exec(`ALTER TABLE TrackFiles ADD COLUMN ${column} REAL`);
  }
  if (!columns.has("flac_level8_checked")) db.exec("ALTER TABLE TrackFiles ADD COLUMN flac_level8_checked INTEGER");
  if (!columns.has("lyrics_state")) db.exec("ALTER TABLE TrackFiles ADD COLUMN lyrics_state TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_track_files_replaygain_pending
      ON TrackFiles(album_edition_id, library_id)
      WHERE replaygain_album_gain IS NULL AND file_type = 'track' AND library_slot = 'stereo';
    CREATE INDEX IF NOT EXISTS idx_track_files_codec ON TrackFiles(codec);
    CREATE INDEX IF NOT EXISTS idx_track_files_flac_level8_pending ON TrackFiles(id) WHERE ${FLAC_LEVEL8_PENDING_SQL};
    CREATE INDEX IF NOT EXISTS idx_track_files_lyrics_state ON TrackFiles(lyrics_state, id) WHERE file_type = 'track';
    CREATE INDEX IF NOT EXISTS idx_track_files_lossless_source ON TrackFiles(id) WHERE ${LOSSLESS_SOURCE_PENDING_SQL};
  `);
}

/**
 * SQL that clears the measured columns when an upsert/update replaces the
 * file's bytes: a different size, or the same path with a new mtime. Same rule
 * as the managed-tag fingerprint reset.
 */
export function byteFactInvalidationSql(current: string, next: { size: string; modifiedAt: string }): string {
  const changed = `(${current}.file_size IS NOT ${next.size} OR ${current}.modified_at IS NOT ${next.modifiedAt})`;
  return BYTE_FACT_COLUMNS
    .map((column) => `${column} = CASE WHEN ${changed} THEN NULL ELSE ${current}.${column} END`)
    .join(",\n        ");
}

/** SET fragment for a writer that already knows the file's bytes changed. */
export const CLEAR_BYTE_FACTS_SQL = BYTE_FACT_COLUMNS.map((column) => `${column} = NULL`).join(", ");
