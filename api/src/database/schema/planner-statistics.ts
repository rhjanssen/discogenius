import type Database from "better-sqlite3";

/**
 * Without statistics SQLite takes `library_id = ?` for a narrow filter, and reads
 * every monitored album or edition of a library to find the ones of one album.
 * These rows say how many entries share a library. They are fixed instead of
 * collected: ANALYZE reads the whole database (six minutes for 10 GB on a hard
 * disk), and its result differs per library, so nothing could be said in advance
 * about how a query runs.
 */
const STATISTICS = [
  ["LibraryAlbums", "idx_library_albums_release_group", "20000 2"],
  ["LibraryAlbums", "sqlite_autoindex_LibraryAlbums_1", "20000 10000 1"],
  ["LibraryEditions", "idx_library_editions_edition", "20000 2"],
  ["LibraryEditions", "idx_library_releases_library", "20000 10000 1"],
  ["LibraryEditions", "sqlite_autoindex_LibraryEditions_1", "20000 10000 1"],
];

export function ensurePlannerStatistics(db: Database.Database): void {
  // Creates sqlite_stat1 when it is missing, without reading a table.
  db.exec("ANALYZE sqlite_schema");
  const current = db.prepare("SELECT tbl, idx, stat FROM sqlite_stat1 ORDER BY tbl, idx").raw().all();
  if (JSON.stringify(current) === JSON.stringify(STATISTICS)) return;

  db.transaction(() => {
    db.prepare("DELETE FROM sqlite_stat1").run();
    const insert = db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)");
    for (const row of STATISTICS) insert.run(row);
  })();
  db.exec("ANALYZE sqlite_schema");
}
