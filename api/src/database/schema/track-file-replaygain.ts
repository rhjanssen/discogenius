import type Database from "better-sqlite3";

export const TRACK_FILE_REPLAYGAIN_COLUMNS = [
  "replaygain_track_gain",
  "replaygain_track_peak",
  "replaygain_album_gain",
  "replaygain_album_peak",
] as const;

/**
 * Measured ReplayGain on TrackFiles. Additive columns, no user_version bump.
 * The partial index keeps the backfill's "albums still to measure" lookup off
 * a TrackFiles scan. Idempotent.
 */
export function migrateTrackFileReplayGain(db: Database.Database): void {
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
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_track_files_replaygain_pending
      ON TrackFiles(album_edition_id, library_id)
      WHERE replaygain_album_gain IS NULL AND file_type = 'track' AND library_slot = 'stereo';
    CREATE INDEX IF NOT EXISTS idx_track_files_codec ON TrackFiles(codec);
  `);
}

/**
 * SQL that clears a measured column when an upsert/update replaces the file's
 * bytes: a different size, or the same path with a new mtime. Same rule as the
 * managed-tag fingerprint reset.
 */
export function replayGainInvalidationSql(current: string, next: { size: string; modifiedAt: string }): string {
  const changed = `(${current}.file_size IS NOT ${next.size} OR ${current}.modified_at IS NOT ${next.modifiedAt})`;
  return TRACK_FILE_REPLAYGAIN_COLUMNS
    .map((column) => `${column} = CASE WHEN ${changed} THEN NULL ELSE ${current}.${column} END`)
    .join(",\n        ");
}

/** SET fragment for a writer that already knows the file's bytes changed. */
export const CLEAR_REPLAYGAIN_SQL = TRACK_FILE_REPLAYGAIN_COLUMNS.map((column) => `${column} = NULL`).join(", ");
