/**
 * The one rule for disabled libraries: their LibraryAlbums, LibraryEditions,
 * LibraryVideos, exclusions and files stay on disk and in the database, but
 * they never count toward monitored, locked, user-decision or downloaded
 * state. Readers filter `library_id IN (${ENABLED_LIBRARY_IDS_SQL})` or join
 * `Libraries ... AND enabled = 1`.
 */
export const ENABLED_LIBRARY_IDS_SQL = "SELECT id FROM Libraries WHERE enabled = 1";
