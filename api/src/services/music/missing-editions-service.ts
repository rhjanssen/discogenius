import { db, withSqliteWriteGate } from "../../database.js";
import type { MissingEditionContract, MissingEditionsResponseContract, MissingReason } from "../../contracts/wanted.js";
import { CommandNames } from "../commands/command-names.js";
import { buildTrackFileCompletionExistsPredicate } from "../download/track-file-completion.js";
import { albumCoverLocalUrl, imageContainerFromImagesColumn } from "../metadata/media-cover-service.js";
import { acquisitionProfileSlot } from "./acquisition-download-command.js";
import { queueAcquisitionPlan } from "./acquisition-plan-executor.js";

const hasFile = buildTrackFileCompletionExistsPredicate("track", "monitored.library_id");
const EDITION_TRACKS = `
  FROM Tracks track
  JOIN Recordings recording ON recording.id = track.recording_id
  WHERE track.album_edition_id = monitored.edition_id AND recording.is_video = 0`;

type MissingRow = {
  id: number;
  plan_id: number | null;
  provider: string | null;
  album_mbid: string;
  title: string;
  edition_title: string | null;
  images: string | null;
  artist_name: string | null;
  release_date: string | null;
  library_name: string;
  allowed_source_formats: string;
  total_tracks: number;
  missing_tracks: number;
  available_tracks: number;
  queue_id: number | null;
  queue_started: number | null;
};

function loadMissingRows(ids: number[]): MissingRow[] {
  const rows = db.prepare(`
    SELECT
      monitored.id,
      plan.id AS plan_id,
      plan.provider,
      album.mbid AS album_mbid,
      album.title,
      edition.title AS edition_title,
      album.images,
      artist.name AS artist_name,
      album.first_release_date AS release_date,
      library.name AS library_name,
      profile.allowed_source_formats,
      (SELECT COUNT(*) ${EDITION_TRACKS}) AS total_tracks,
      (SELECT COUNT(*) ${EDITION_TRACKS} AND NOT ${hasFile}) AS missing_tracks,
      (SELECT COUNT(*) ${EDITION_TRACKS} AND NOT ${hasFile} AND EXISTS (
        SELECT 1 FROM AcquisitionPlanTracks planned WHERE planned.plan_id = plan.id AND planned.track_id = track.id
      )) AS available_tracks,
      queue.id AS queue_id,
      queue.command_id IS NOT NULL AS queue_started
    FROM json_each(?) wanted
    JOIN LibraryEditions monitored ON monitored.id = wanted.value
    JOIN Libraries library ON library.id = monitored.library_id
    JOIN quality_profiles profile ON profile.id = library.quality_profile_id
    JOIN AlbumEditions edition ON edition.id = monitored.edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    LEFT JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
    LEFT JOIN AcquisitionPlans plan
      ON plan.library_id = monitored.library_id
     AND plan.edition_id = monitored.edition_id
     AND plan.plan_key = monitored.preferred_plan_key
     AND plan.state = 'current'
    LEFT JOIN DownloadQueue queue ON queue.id = (
      SELECT waiting.id FROM DownloadQueue waiting
      WHERE waiting.library_id = monitored.library_id AND waiting.edition_id = monitored.edition_id
      ORDER BY waiting.command_id IS NULL, waiting.id
      LIMIT 1
    )
    ORDER BY wanted.key
  `).all(JSON.stringify(ids)) as MissingRow[];
  return rows;
}

function lastDownloadError(planId: number): string | null {
  const row = db.prepare(`
    SELECT status, error FROM commands
    WHERE name = ? AND status IN ('failed', 'completed', 'cancelled') AND ref_id = ?
    ORDER BY id DESC LIMIT 1
  `).get(CommandNames.DownloadAlbum, `acquisition-plan:${planId}`) as { status: string; error: string | null } | undefined;
  return row?.status === "failed" ? row.error || "The download failed" : null;
}

function toContract(row: MissingRow): MissingEditionContract {
  const error = row.queue_id == null && row.plan_id != null ? lastDownloadError(row.plan_id) : null;
  let reason: MissingReason = "available";
  if (row.queue_id != null) reason = row.queue_started ? "downloading" : "queued";
  else if (error) reason = "failed";
  else if (row.available_tracks === 0) reason = "unavailable";
  return {
    id: row.id,
    albumId: row.album_mbid,
    title: row.title,
    editionTitle: row.edition_title && row.edition_title !== row.title ? row.edition_title : null,
    artistName: row.artist_name,
    cover: albumCoverLocalUrl({ albumMbid: row.album_mbid, images: imageContainerFromImagesColumn(row.images) }),
    releaseDate: row.release_date,
    libraryName: row.library_name,
    slot: acquisitionProfileSlot(row.allowed_source_formats) ?? "stereo",
    totalTracks: row.total_tracks,
    missingTracks: row.missing_tracks,
    availableTracks: row.available_tracks,
    reason,
    provider: row.provider,
    error,
  };
}

/**
 * Monitored editions with tracks that have no file yet, and why, newest album
 * first.
 *
 * Walks the release-date index and only looks up albums the library monitors.
 * An edition is checked when the walk reaches it and the walk stops at a full
 * page, so the first page does not depend on the size of the library.
 */
export function listMissingEditions(options: { limit: number; offset: number }): MissingEditionsResponseContract {
  const editions = db.prepare(`
    SELECT monitored.id, EXISTS (
      SELECT 1 FROM TrackLibraryIndex entry
      WHERE entry.album_edition_id = monitored.edition_id
        AND NOT EXISTS (
          SELECT 1 FROM TrackFiles track_file INDEXED BY idx_track_files_audio_completion
          WHERE track_file.library_id = monitored.library_id
            AND track_file.track_id = entry.track_id
            AND track_file.file_class = 'audio'
        )
    ) AS missing
    FROM Albums album INDEXED BY idx_albums_release_date
    CROSS JOIN AlbumEditions edition ON edition.release_group_id = album.id
    CROSS JOIN LibraryEditions monitored ON monitored.edition_id = edition.id
    CROSS JOIN Libraries library ON library.id = monitored.library_id AND library.enabled = 1
    WHERE album.id IN (SELECT release_group_id FROM LibraryAlbums)
    ORDER BY album.first_release_date IS NULL, album.first_release_date DESC, album.id
    LIMIT -1 OFFSET ?
  `);

  const found: number[] = [];
  let position = options.offset;
  let hasMore = false;
  for (const { id, missing } of editions.iterate(options.offset) as Iterable<{ id: number; missing: number }>) {
    if (found.length === options.limit) {
      hasMore = true;
      break;
    }
    position += 1;
    if (missing) found.push(id);
  }
  return { items: loadMissingRows(found).map(toContract), hasMore, nextOffset: position };
}

/** Queues the download of one monitored edition in its own library. What is monitored stays as it is. */
export function downloadMissingEdition(libraryEditionId: number): Promise<boolean> {
  return withSqliteWriteGate(() => {
    const planId = db.prepare(`
      SELECT id FROM SelectedAcquisitionPlans WHERE library_edition_id = ? AND state = 'current'
    `).pluck().get(libraryEditionId) as number | undefined;
    return planId !== undefined && queueAcquisitionPlan(db, planId).queued;
  }, "wanted:download");
}
