import { db, withSqliteWriteGate } from "../../database.js";
import type { MissingEditionContract, MissingEditionsResponseContract, MissingReason } from "../../contracts/wanted.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { CommandNames } from "../commands/command-names.js";
import { buildTrackFileCompletionExistsPredicate } from "../download/track-file-completion.js";
import { albumCoverLocalUrl, imageContainerFromImagesColumn } from "../metadata/media-cover-service.js";
import { acquisitionProfileSlot } from "./acquisition-download-command.js";
import { queueAcquisitionPlan } from "./acquisition-plan-executor.js";

const SCAN_CHUNK = 500;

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

/** Every monitored edition in an enabled library, newest album first. */
function listMonitoredEditionIds(): number[] {
  return db.prepare(`
    SELECT monitored.id
    FROM LibraryEditions monitored
    JOIN Libraries library ON library.id = monitored.library_id AND library.enabled = 1
    JOIN AlbumEditions edition ON edition.id = monitored.edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    ORDER BY album.first_release_date IS NULL, album.first_release_date DESC, album.title, monitored.id
  `).pluck().all() as number[];
}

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
 * Monitored editions with tracks that have no file yet, and why.
 *
 * Whether an edition is complete is asked per edition, and only until the page
 * is full, in chunks that leave the event loop free: a mostly complete library
 * has to look at thousands of editions to find the few that are not.
 */
export async function listMissingEditions(options: { limit: number; offset: number }): Promise<MissingEditionsResponseContract> {
  const ids = listMonitoredEditionIds();
  const isMissing = db.prepare(`
    SELECT EXISTS (SELECT 1 ${EDITION_TRACKS} AND NOT ${hasFile})
    FROM LibraryEditions monitored WHERE monitored.id = ?
  `).pluck();

  const found: number[] = [];
  let position = options.offset;
  while (position < ids.length && found.length < options.limit) {
    if (isMissing.get(ids[position]) === 1) found.push(ids[position]);
    position += 1;
    if ((position - options.offset) % SCAN_CHUNK === 0) await yieldToEventLoop();
  }
  return {
    items: loadMissingRows(found).map(toContract),
    hasMore: position < ids.length,
    nextOffset: position,
  };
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
