import { leftJoinSelectedPlanSql } from "./selected-plan-sql.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";

const EDITIONS_PER_READ = 50;
const ROWS_PER_WRITE = 500;

/**
 * Bring the popularity the track list sorts by up to date for one artist: the
 * catalogue recording's or, when higher, that of the provider track an enabled
 * library selected. Only rows that changed are written, so writers wait for
 * those and not for the calculation. A track whose recording turned out to be a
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
      SELECT
        entry.track_id AS id,
        entry.popularity AS stored,
        COALESCE(recording.is_video, 0) AS is_video,
        MAX(COALESCE(recording.popularity, 0), COALESCE(MAX(provider_track.popularity), 0)) AS current
      FROM TrackLibraryIndex entry
      JOIN Tracks track ON track.id = entry.track_id
      LEFT JOIN Recordings recording ON recording.id = track.recording_id
      LEFT JOIN LibraryEditions library_edition ON library_edition.edition_id = entry.album_edition_id
        AND library_edition.library_id IN (SELECT id FROM Libraries WHERE enabled = 1)
      ${leftJoinSelectedPlanSql("library_edition")}
      LEFT JOIN AcquisitionPlanTracks plan_track
        ON plan_track.plan_id = plan.id AND plan_track.track_id = entry.track_id
      LEFT JOIN ProviderTrackMatches track_match
        ON track_match.id = plan_track.provider_track_match_id AND track_match.match_state = 'accepted'
      LEFT JOIN ProviderEditionMembers member ON member.id = track_match.provider_edition_member_id
      LEFT JOIN ProviderItems provider_track ON provider_track.id = member.member_item_id
      WHERE entry.album_edition_id IN (${chunk.map(() => "?").join(",")})
      GROUP BY entry.track_id
      HAVING current <> stored OR is_video = 1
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

/** An artist or album is as well known as its five best known songs; a song it does not have counts as unknown. */
const BEST_KNOWN_SONGS = 5;

/**
 * Work out the popularity the artist and album lists sort by, from the songs in
 * the track list: of one artist, or of everyone. Only rows that changed are written.
 */
export async function refreshCataloguePopularity(artistMbid: string | null = null): Promise<number> {
  let written = 0;
  for (const [table, owner, artist] of [["ArtistMetadata", "album.artist_metadata_id", "mbid"], ["Albums", "album.id", "artist_mbid"]] as const) {
    const changed = db.prepare(`
      WITH songs AS (
        SELECT ${owner} AS id, track.recording_id, MAX(entry.popularity) AS popularity
        FROM Albums album
        CROSS JOIN AlbumEditions edition ON edition.release_group_id = album.id
        CROSS JOIN TrackLibraryIndex entry ON entry.album_edition_id = edition.id
        CROSS JOIN Tracks track ON track.id = entry.track_id
        ${artistMbid ? "WHERE album.artist_mbid = @artistMbid" : ""}
        GROUP BY 1, 2
      ), ranked AS (
        SELECT id, popularity, ROW_NUMBER() OVER (PARTITION BY id ORDER BY popularity DESC) AS place FROM songs
      ), current AS (
        SELECT id, ROUND(SUM(popularity) / ${BEST_KNOWN_SONGS}, 1) AS popularity
        FROM ranked WHERE place <= ${BEST_KNOWN_SONGS} GROUP BY id
      )
      SELECT stored.id, current.popularity
      FROM ${table} stored LEFT JOIN current ON current.id = stored.id
      WHERE stored.popularity IS NOT current.popularity
        ${artistMbid ? `AND stored.${artist} = @artistMbid` : ""}
    `).all(artistMbid ? { artistMbid } : {});
    const update = db.prepare(`
      UPDATE ${table} SET popularity = value ->> 'popularity' FROM json_each(?) WHERE ${table}.id = value ->> 'id'
    `);
    for (let start = 0; start < changed.length; start += ROWS_PER_WRITE) {
      const chunk = JSON.stringify(changed.slice(start, start + ROWS_PER_WRITE));
      written += (await withSqliteWriteGate(() => update.run(chunk), "catalogue-popularity")).changes;
    }
  }
  return written;
}
