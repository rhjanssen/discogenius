import type Database from "better-sqlite3";

/**
 * Without statistics SQLite takes `library_id = ?` for a narrow filter, and reads
 * every monitored album or edition of a library to find the ones of one album.
 * The same goes for every item of a type that a provider has, every video and every file.
 * These rows say how many entries share such a value. They are fixed instead of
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
  ["ProviderItems", "idx_provider_items_entity_title", "1000000 250000 4"],
  ["ProviderItems", "idx_provider_items_type", "1000000 250000 80000 1"],
  ["ProviderItems", "sqlite_autoindex_ProviderItems_1", "1000000 250000 80000 1"],
  ["Recordings", "idx_recordings_video", "1000000 100000"],
  ["TrackFiles", "idx_track_files_file_type", "100000 50000"],
  ["TrackFiles", "idx_track_files_library_artist", "100000 50000 200"],
  ["TrackFiles", "idx_track_files_library_recording", "100000 50000 2"],
  ["TrackFiles", "idx_track_files_library_release", "100000 50000 12"],
  ["TrackFiles", "idx_track_files_library_track", "100000 50000 2"],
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
