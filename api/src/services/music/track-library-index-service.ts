import { db, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";

const EDITIONS_PER_READ = 50;

/**
 * Bring the popularity the track list sorts by up to date for one artist. Only
 * rows that changed are written. A track whose recording turned out to be a
 * video leaves the index.
 */
export async function refreshTrackLibraryPopularity(artistMbid: string): Promise<number> {
  const editionIds = db.prepare(`
    SELECT edition.id
    FROM Albums album
    JOIN AlbumEditions edition ON edition.release_group_id = album.id
    WHERE album.artist_mbid = ?
      AND EXISTS (SELECT 1 FROM LibraryEditions monitored WHERE monitored.edition_id = edition.id)
  `).pluck().all(artistMbid) as number[];
  const remove = db.prepare("DELETE FROM TrackLibraryIndex WHERE track_id = ?");
  const update = db.prepare("UPDATE TrackLibraryIndex SET popularity = ? WHERE track_id = ?");
  let updated = 0;
  for (let start = 0; start < editionIds.length; start += EDITIONS_PER_READ) {
    const chunk = editionIds.slice(start, start + EDITIONS_PER_READ);
    const changed = db.prepare(`
      SELECT entry.track_id AS id, COALESCE(recording.popularity, 0) AS current, COALESCE(recording.is_video, 0) AS is_video
      FROM TrackLibraryIndex entry
      JOIN Tracks track ON track.id = entry.track_id
      LEFT JOIN Recordings recording ON recording.id = track.recording_id
      WHERE entry.album_edition_id IN (${chunk.map(() => "?").join(",")})
        AND (entry.popularity <> COALESCE(recording.popularity, 0) OR recording.is_video = 1)
    `).all(...chunk) as Array<{ id: number; current: number; is_video: number }>;
    if (changed.length > 0) {
      await withSqliteWriteGate(() => db.transaction(() => {
        for (const row of changed) {
          if (row.is_video) remove.run(row.id);
          else update.run(row.current, row.id);
        }
      })(), "track-library-popularity");
      updated += changed.length;
    }
    await yieldToEventLoop();
  }
  return updated;
}
