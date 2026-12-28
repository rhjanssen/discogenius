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

/** Release MBID -> release-group MBID (both lowercase) for every catalogued edition. */
export function editionReleaseGroups(): Map<string, string> {
  const rows = db.prepare(`
    SELECT LOWER(mbid) AS mbid, LOWER(release_group_mbid) AS release_group_mbid
    FROM AlbumEditions
    WHERE mbid IS NOT NULL AND release_group_mbid IS NOT NULL
  `).all() as Array<{ mbid: string; release_group_mbid: string }>;
  const map = new Map<string, string>();
  for (const row of rows) map.set(row.mbid, row.release_group_mbid);
  return map;
}
