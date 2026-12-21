import type Database from "better-sqlite3";

/**
 * Migration: track-file-missing-mark
 *
 * `missing_since` marks a file a scan did not find. A later scan removes the
 * row if the file is still gone. Additive nullable column, no user_version
 * bump. Idempotent.
 */
export function migrateTrackFileMissingMark(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(TrackFiles)").all() as Array<{ name: string }>;
  if (columns.length > 0 && !columns.some((column) => column.name === "missing_since")) {
    db.exec("ALTER TABLE TrackFiles ADD COLUMN missing_since TEXT");
  }
}
