import type Database from "better-sqlite3";
import type { CreditedAlbumsContract, CreditedScope } from "../../contracts/config.js";

/** Every followed artist takes along the same kind of albums; the next curation pass acts on it. */
export function applyCreditedScope(db: Database.Database, scope: CreditedScope): void {
  db.prepare("UPDATE LibraryArtists SET credited_scope = ?, updated_at = CURRENT_TIMESTAMP WHERE credited_scope <> ?")
    .run(scope, scope);
}

/** Albums that curation keeps only because a followed artist is also on them, and their files. */
export function creditedAlbums(db: Database.Database): CreditedAlbumsContract {
  const rows = db.prepare(`
    WITH album AS (
      SELECT edition.release_group_id AS id,
        MIN(CASE claim.scope_type WHEN 'primary' THEN 0 WHEN 'release_credit' THEN 1 ELSE 2 END) AS reason
      FROM LibraryEditionScopes claim
      JOIN LibraryEditions monitored ON monitored.id = claim.library_edition_id
      JOIN AlbumEditions edition ON edition.id = monitored.edition_id
      GROUP BY edition.release_group_id
    )
    SELECT album.reason, COUNT(DISTINCT album.id) AS albums, COUNT(file.id) AS files, COALESCE(SUM(file.file_size), 0) AS bytes
    FROM album
    LEFT JOIN TrackFiles file ON file.release_group_id = album.id AND file.file_type = 'track'
    WHERE album.reason > 0
      AND NOT EXISTS (SELECT 1 FROM LibraryAlbums chosen WHERE chosen.release_group_id = album.id AND chosen.decision = 'user')
    GROUP BY album.reason
  `).all() as Array<{ reason: number; albums: number; files: number; bytes: number }>;
  const of = (reason: number) => {
    const { albums = 0, files = 0, bytes = 0 } = rows.find((row) => row.reason === reason) ?? {};
    return { albums, files, bytes };
  };
  return { shared: of(1), appearsOn: of(2) };
}
