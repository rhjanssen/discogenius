import type Database from "better-sqlite3";

/**
 * Tracks when an edition refresh had to be deferred because a file, download,
 * waiting request, or identity collision held a track MusicBrainz changed or
 * removed. Nullable columns only; user_version stays 46 so existing DBs upgrade
 * seamlessly without resetting queued jobs.
 */
export function migrateDeferredEditionRefresh(db: Database.Database): void {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'AlbumEditions'").get();
  if (!table) return;
  const columns = new Set(
    (db.prepare("PRAGMA table_info(AlbumEditions)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!columns.has("refresh_deferred_reason")) {
    db.exec("ALTER TABLE AlbumEditions ADD COLUMN refresh_deferred_reason TEXT");
  }
  if (!columns.has("refresh_deferred_at")) {
    db.exec("ALTER TABLE AlbumEditions ADD COLUMN refresh_deferred_at DATETIME");
  }
}
