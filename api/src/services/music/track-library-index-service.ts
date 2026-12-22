import { db, withSqliteWriteGate } from "../../database.js";

const EDITIONS_PER_READ = 200;

/**
 * Bring the popularity the track list sorts by up to date: the catalogue
 * recording's or, when higher, that of the provider track an enabled library selected. Only rows that
 * changed are written, so writers wait for those and not for the calculation.
 * A track whose recording turned out to be a video leaves the index.
 */
export async function refreshTrackLibraryPopularity(yieldToEventLoop?: () => Promise<void>): Promise<number> {
  const editionIds = db.prepare("SELECT DISTINCT album_edition_id FROM TrackLibraryIndex").pluck().all() as number[];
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
      LEFT JOIN SelectedAcquisitionPlans plan
        ON plan.library_edition_id = library_edition.id AND plan.state = 'current'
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
    await yieldToEventLoop?.();
  }
  return updated;
}
