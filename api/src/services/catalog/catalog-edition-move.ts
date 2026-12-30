import type Database from "better-sqlite3";

/**
 * MusicBrainz put an edition under another album. Everything that names the old
 * album because of this edition goes along: the choice in a library, a refusal
 * by the user, the files and the waiting download. Curation then judges both
 * albums. A running download or import holds the old album in its payload, so
 * the edition stays where it is until the next refresh.
 */
export function moveEditionToAlbum(db: Database.Database, editionMbid: string, albumMbid: string, artistMbid: string): boolean {
  if (!db.inTransaction) throw new Error("Moving an edition requires an active transaction");
  const edition = db.prepare(`SELECT edition.id, album.id AS album_id, album.mbid AS album_mbid
    FROM AlbumEditions edition JOIN Albums album ON album.id = edition.release_group_id WHERE edition.mbid = ?`)
    .get(editionMbid) as { id: number; album_id: number; album_mbid: string };
  const running = db.prepare(`SELECT 1 FROM commands WHERE status IN ('queued','started')
    AND name IN ('DownloadAlbum','DownloadTrack','DownloadVideo','ImportDownload')
    AND json_extract(payload,'$.releaseMbid') = ? LIMIT 1`).get(editionMbid);
  if (running) return false;
  const move = {
    edition: edition.id, editionMbid, from: edition.album_id, fromMbid: edition.album_mbid,
    to: db.prepare("SELECT id FROM Albums WHERE mbid = ?").pluck().get(albumMbid) as number, toMbid: albumMbid,
  };

  db.prepare(`INSERT OR IGNORE INTO LibraryAlbums (library_id, release_group_id, selection_mode, locked, decision, reason, curation_version)
    SELECT chosen.library_id, @to, chosen.selection_mode, chosen.locked, chosen.decision, chosen.reason, chosen.curation_version
    FROM LibraryEditions chosen_edition
    JOIN LibraryAlbums chosen ON chosen.library_id = chosen_edition.library_id AND chosen.release_group_id = @from
    WHERE chosen_edition.edition_id = @edition AND NOT EXISTS (
      SELECT 1 FROM LibraryUserExclusions refused
      WHERE refused.library_id = chosen.library_id AND refused.release_group_id = @to AND refused.edition_id IS NULL
    )`).run(move);
  db.prepare(`UPDATE LibraryEditions AS moved SET representative = 0
    WHERE edition_id = @edition AND EXISTS (
      SELECT 1 FROM LibraryEditions other JOIN AlbumEditions edition ON edition.id = other.edition_id
      WHERE other.library_id = moved.library_id AND other.representative = 1 AND edition.release_group_id = @to
    )`).run(move);
  db.prepare("UPDATE LibraryUserExclusions SET release_group_id = @to WHERE edition_id = @edition").run(move);

  db.prepare("UPDATE TrackFiles SET release_group_id = @to, canonical_release_group_mbid = @toMbid WHERE album_edition_id = @edition").run(move);
  for (const table of ["MetadataFiles", "LyricFiles", "ExtraFiles"]) {
    db.prepare(`UPDATE ${table} SET canonical_release_group_mbid = @toMbid
      WHERE canonical_release_group_mbid = @fromMbid AND canonical_release_mbid = @editionMbid`).run(move);
  }
  db.prepare(`UPDATE DownloadQueue SET album_id = @toMbid,
      payload = json_set(payload, '$.releaseGroupMbid', @toMbid, '$.albumId', @toMbid)
    WHERE edition_id = @edition`).run(move);

  db.prepare("UPDATE AlbumEditions SET release_group_mbid = ?, artist_mbid = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(albumMbid, artistMbid, edition.id);
  return true;
}
