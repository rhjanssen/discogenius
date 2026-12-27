import { db } from "../../database.js";

export interface IdentifiedFile {
  file_path: string;
  library: number;
  edition: string;
  release_group: string;
  artist: string;
}

/** The files whose edition is known: what a server shows is judged by the files it shows, not by names. */
export function identifiedFiles(): IdentifiedFile[] {
  return db.prepare(`
    SELECT file.file_path, COALESCE(file.library_id, 0) AS library, LOWER(edition.mbid) AS edition,
      LOWER(edition.release_group_mbid) AS release_group, LOWER(edition.artist_mbid) AS artist
    FROM TrackFiles file
    JOIN AlbumEditions edition ON edition.id = file.album_edition_id
    WHERE file.file_type = 'track' AND file.missing_since IS NULL AND edition.mbid IS NOT NULL
  `).all() as IdentifiedFile[];
}

export function isEditionOf(releaseMbid: string, releaseGroupMbid: string): boolean {
  return db.prepare("SELECT 1 FROM AlbumEditions WHERE mbid = ? AND release_group_mbid = ?").get(releaseMbid, releaseGroupMbid) !== undefined;
}
