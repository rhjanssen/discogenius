import { db } from "../../database.js";
import type { VideoContract, VideosListResponseContract } from "../../contracts/catalog.js";
import type {
  AlbumAssociatedVideoContract,
  LibraryFileContract,
  VideoAlbumRefContract,
  VideoDetailContract,
  VideoProviderOfferContract,
} from "../../contracts/media.js";
import { streamingProviderManager } from "../providers/index.js";
import { videoCoverLocalUrl, albumCoverLocalUrl, imageContainerFromImagesColumn } from "../metadata/media-cover-service.js";
import { compareVideoOffersByQualityThenProvider } from "./video-offer-resolver.js";
import { getConfigSection } from "../config/config.js";
import { isVideoVariantDownloadAllowed } from "./video-type-filter.js";
import { VIDEO_ALBUM_ASSOCIATION_KIND_SQL } from "./video-album-association.js";
import { mainVideoMayFollowAudioRelationSql } from "./live-performance-markers.js";
import {
  relatedTracksForVideoDetail,
  manuallySelectedVideoPredicate,
  monitoredVideoPredicate,
} from "./library-video-monitoring.js";
import { resolvePersistedVideoPlacement } from "./video-placement-resolver.js";

type SortableVideoField = "name" | "popularity" | "scannedAt" | "releaseDate";

type VideoRow = {
  id: number | string;
  title: string;
  duration: number;
  release_date?: string | null;
  version?: string | null;
  video_variant?: string | null;
  explicit?: number | boolean | null;
  quality?: string | null;
  current_quality?: string | null;
  provider?: string | null;
  provider_id?: string | null;


  cover?: string | null;
  cover_art_url?: string | null;
  url?: string | null;
  path?: string | null;
  artist_id: number | string;
  artist_name?: string | null;
  monitored?: number | boolean | null;
  monitored_lock?: number | boolean | null;
  created_at?: string | null;
  updated_at?: string | null;
  last_scanned?: string | null;
  popularity?: number | null;
};

type GroupedVideoOfferRow = {
  recording_id: string;
  provider: string;
  provider_id: string;
  quality: string | null;
  url: string | null;
};

export interface ListVideosQuery {
  limit: number;
  offset: number;
  search?: string;
  monitored?: boolean;
  downloaded?: boolean;
  locked?: boolean;
  provider?: string;
  sort?: string;
  dir?: string;
}

function normalizeSortDirection(value: string | undefined): "ASC" | "DESC" {
  return String(value || "").toLowerCase() === "asc" ? "ASC" : "DESC";
}

function normalizeSortField(value: string | undefined): SortableVideoField {
  switch (value) {
    case "name":
    case "popularity":
    case "scannedAt":
    case "releaseDate":
      return value;
    default:
      return "releaseDate";
  }
}

function mapVideoRow(
  row: VideoRow,
  isDownloaded: boolean,
  groupedOffers: GroupedVideoOfferRow[] = [],
  preferredProvider?: string,
): VideoContract {
  // UI cover fields are always the local /media-cover URL — never raw provider UUIDs.
  const coverArtUrl = videoCoverLocalUrl(row.id, row.cover_art_url);
  const normalizedPreferredProvider = String(preferredProvider || "").trim();
  const preferredOffer = groupedOffers.find((offer) => offer.provider === normalizedPreferredProvider)
    ?? groupedOffers[0];
  return {
    id: String(row.id),
    title: row.title,
    duration: Number(row.duration || 0),
    release_date: row.release_date ?? null,
    version: row.version ?? null,
    explicit: row.explicit === undefined || row.explicit === null ? undefined : Boolean(row.explicit),
    quality: preferredOffer?.quality || row.current_quality || row.quality || null,
    provider: preferredOffer?.provider || row.provider || null,
    provider_id: preferredOffer?.provider_id || row.provider_id || null,
    providers: [...new Set(groupedOffers.map((offer) => offer.provider))],
    provider_offers: groupedOffers.map((offer) => ({
      provider: offer.provider,
      provider_id: offer.provider_id,
      quality: offer.quality,
      url: offer.url,
    })),
    cover: coverArtUrl,
    cover_id: coverArtUrl,
    cover_art_url: coverArtUrl,
    url: preferredOffer?.url || row.url || null,
    path: row.path ?? null,
    artist_id: String(row.artist_id),
    artist_name: row.artist_name ?? undefined,
    is_monitored: Boolean(row.monitored),
    monitored_lock: Boolean(row.monitored_lock),
    downloaded: isDownloaded,
    is_downloaded: isDownloaded,
    created_at: row.created_at ?? undefined,
    updated_at: row.updated_at ?? undefined,
  };
}

function mapVideoDetail(row: VideoRow, isDownloaded: boolean): VideoDetailContract {
  const mapped = mapVideoRow(row, isDownloaded);
  const variant = String(row.video_variant || "").trim().toLowerCase() || "video";

  return {
    id: mapped.id,
    title: mapped.title,
    duration: mapped.duration,
    artist_id: mapped.artist_id,
    artist_name: mapped.artist_name,
    release_date: mapped.release_date,
    version: mapped.version,
    video_variant: variant,
    explicit: mapped.explicit,
    quality: mapped.quality,
    cover: mapped.cover,
    cover_id: mapped.cover_id,
    cover_art_url: mapped.cover_art_url,
    is_monitored: mapped.is_monitored,
    monitored_lock: mapped.monitored_lock,
    downloaded: mapped.downloaded ?? false,
    is_downloaded: mapped.is_downloaded,
  };
}

function persistedPlacementForDetail(videoRecordingId: string): VideoDetailContract["placement"] {
  const persisted = resolvePersistedVideoPlacement(videoRecordingId);
  if (!persisted) return null;
  const selection = db.prepare(`
    SELECT placement_selection_mode
    FROM LibraryVideos
    WHERE video_recording_id = ?
    ORDER BY id
  `).get(videoRecordingId) as { placement_selection_mode?: string } | undefined;
  return {
    mode: persisted.mode,
    placement_library_id: persisted.placementLibraryId,
    inline_track_id: persisted.inlineTrackId,
    inline_slot: persisted.inlineSlot,
    selection_mode: selection?.placement_selection_mode === "manual" ? "manual" : "auto",
  };
}

/**
 * Prefer a provider title over the "Unknown Video" placeholder only for
 * provider-catalog videos that lack a canonical MusicBrainz identity.
 */
function videoDisplayTitleSql(alias: string, providerAlias = "provider_item"): string {
  return `
  CASE
    WHEN ${alias}.title IS NOT NULL
      AND TRIM(${alias}.title) != ''
      AND LOWER(TRIM(${alias}.title)) != 'unknown video'
    THEN CASE
      WHEN ${alias}.disambiguation IS NOT NULL
        AND TRIM(${alias}.disambiguation) != ''
        AND INSTR(LOWER(${alias}.title), LOWER(TRIM(${alias}.disambiguation))) = 0
      THEN ${alias}.title || ' (' || TRIM(${alias}.disambiguation) || ')'
      ELSE ${alias}.title
    END
    WHEN ${alias}.mbid IS NULL AND ${alias}.metadata_status = 'provider_catalog'
    THEN COALESCE(
      NULLIF(TRIM(${providerAlias}.title), ''),
      NULLIF(TRIM(${alias}.title), ''),
      'Unknown Video'
    )
    ELSE COALESCE(NULLIF(TRIM(${alias}.title), ''), 'Unknown Video')
  END
`;
}

const VIDEO_DISPLAY_TITLE_SQL = videoDisplayTitleSql("recording");

function videoDownloadedPredicateSql(options: {
  recordingAlias: string;
  providerItemAlias?: string;
}): string {
  const { recordingAlias, providerItemAlias } = options;
  const branches: string[] = [
    `EXISTS (
      SELECT 1
      FROM Libraries video_file_library
      CROSS JOIN TrackFiles video_file INDEXED BY idx_track_files_video_completion
        ON video_file.library_id = video_file_library.id
       AND video_file.recording_id = ${recordingAlias}.id
       AND video_file.file_class = 'video'
      WHERE video_file_library.enabled = 1
    )`,
    `(${recordingAlias}.mbid IS NOT NULL AND EXISTS (
      SELECT 1
      FROM TrackFiles video_file INDEXED BY idx_track_files_canonical_recording_type
      JOIN Libraries video_file_library
        ON video_file_library.id = video_file.library_id
       AND video_file_library.enabled = 1
      WHERE video_file.canonical_recording_mbid = ${recordingAlias}.mbid
        AND video_file.file_type = 'video'
    ))`,
  ];
  if (providerItemAlias) {
    branches.push(`(${providerItemAlias}.provider_id IS NOT NULL AND EXISTS (
      SELECT 1
      FROM TrackFiles video_file INDEXED BY idx_track_files_provider_resource
      JOIN Libraries video_file_library
        ON video_file_library.id = video_file.library_id
       AND video_file_library.enabled = 1
      WHERE video_file.provider = ${providerItemAlias}.provider
        AND video_file.provider_entity_type = 'video'
        AND video_file.provider_id = ${providerItemAlias}.provider_id
        AND video_file.file_type = 'video'
    ))`);
  }
  return `(${branches.join(" OR ")})`;
}

function getCanonicalVideoSelectSql(whereClause: string): string {
  return `
    SELECT
      CAST(recording.id AS TEXT) AS id,
      ${VIDEO_DISPLAY_TITLE_SQL} AS title,
      CASE
        WHEN COALESCE(recording.length_ms, 0) > 0
        THEN CAST(ROUND(recording.length_ms / 1000.0) AS INT)
        WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog'
        THEN COALESCE(CAST(ROUND(provider_item.duration_ms / 1000.0) AS INT), 0)
        ELSE 0
      END AS duration,
      CAST(
        CASE
          WHEN recording.mbid IS NULL AND recording.metadata_status = 'provider_catalog'
          THEN COALESCE(recording.release_date, provider_item.release_date)
          ELSE recording.release_date
        END AS TEXT
      ) AS release_date,
      provider_item.version AS version,
      recording.video_variant AS video_variant,
      provider_item.explicit AS explicit,
      provider_item.video_quality AS quality,
      provider_item.video_quality AS current_quality,
      provider_item.provider AS provider,
      CAST(provider_item.provider_id AS TEXT) AS provider_id,
      COALESCE(recording.cover_image_id, provider_item.cover_id) AS cover,
      recording.cover_image_url AS cover_art_url,
      provider_item.provider_url AS url,
      NULL AS path,
      CAST(COALESCE(recording.artist_mbid, artist.mbid, managed_artist.mbid) AS TEXT) AS artist_id,
      COALESCE(managed_artist.name, artist.name) AS artist_name,
      EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id) AS monitored,
      EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id AND selected_video.selection_mode = 'manual') AS monitored_lock,
      recording.updated_at AS created_at,
      recording.updated_at AS updated_at,
      recording.updated_at AS last_scanned,
      COALESCE(recording.popularity, 0) AS popularity,
      CASE WHEN ${videoDownloadedPredicateSql({ recordingAlias: "recording", providerItemAlias: "provider_item" })} THEN 1 ELSE 0 END AS downloaded
    FROM Recordings recording
    LEFT JOIN ArtistMetadata artist
      ON artist.id = recording.artist_metadata_id
      OR (recording.artist_mbid IS NOT NULL AND artist.mbid = recording.artist_mbid)
    LEFT JOIN ArtistMetadata managed_artist
      ON recording.artist_mbid IS NOT NULL
      AND managed_artist.mbid = recording.artist_mbid
    LEFT JOIN ProviderItems provider_item
      ON provider_item.id = (
        SELECT candidate.id
        FROM ProviderVideoMatches candidate_match
        JOIN ProviderItems candidate
          ON candidate.id = candidate_match.provider_video_item_id
        WHERE candidate_match.recording_id = recording.id
          AND candidate_match.match_state = 'accepted'
          AND candidate.entity_type = 'video'
          AND (
            candidate.availability IS NULL
            OR LOWER(CAST(candidate.availability AS TEXT))
               NOT IN ('0', 'false', 'unavailable', 'no', '')
          )
        ORDER BY
          CASE candidate_match.decision_source WHEN 'manual' THEN 0 ELSE 1 END,
          candidate_match.confidence DESC,
          candidate_match.updated_at DESC
        LIMIT 1
      )
    ${whereClause}
  `;
}

function buildCanonicalVideoWhere(input: ListVideosQuery): {
  whereClause: string;
  params: Array<string | number>;
} {
  const where: string[] = ["recording.is_video = 1"];
  const params: Array<string | number> = [];

  if (input.search) {
    const searchParam = `%${input.search}%`;
    where.push(`recording.id IN (
      SELECT rowid / 4 FROM CatalogSubstringSearch
      WHERE title LIKE ? AND entity_type = 'video'
      UNION
      SELECT artist_video.id
      FROM CatalogSubstringSearch search
      CROSS JOIN Recordings artist_video ON artist_video.artist_metadata_id = search.rowid / 4 AND artist_video.is_video = 1
      WHERE search.title LIKE ? AND search.entity_type = 'artist'
    )`);
    params.push(searchParam, searchParam);
  }

  if (input.monitored !== undefined) {
    // Row existence is the monitoring statement, so the filter asks whether a
    // LibraryVideos row exists rather than reading a flag off the recording.
    where.push(input.monitored ? `EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id)` : `NOT EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id)`);
  }

  if (input.locked !== undefined) {
    // A manual selection is the video equivalent of a lock: the user chose this
    // one, so curation may not reconsider it.
    where.push(input.locked ? `EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id AND selected_video.selection_mode = 'manual')` : `NOT EXISTS (SELECT 1 FROM LibraryVideos selected_video JOIN Libraries selected_video_library ON selected_video_library.id = selected_video.library_id AND selected_video_library.enabled = 1 WHERE selected_video.video_recording_id = recording.id AND selected_video.selection_mode = 'manual')`);
  }

  const providerFilter = String(input.provider || "").trim();
  if (providerFilter) {
    where.push(`recording.id IN (
      SELECT provider_match.recording_id
      FROM ProviderItems provider_filter
      JOIN ProviderVideoMatches provider_match
        ON provider_match.provider_video_item_id = provider_filter.id
       AND provider_match.match_state = 'accepted'
      WHERE provider_filter.entity_type = 'video'
        AND provider_filter.provider = ?
        AND (provider_filter.availability IS NULL
             OR LOWER(CAST(provider_filter.availability AS TEXT)) NOT IN ('0', 'false', 'unavailable', 'no', ''))
    )`);
    params.push(providerFilter);
  }

  return {
    whereClause: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "",
    params,
  };
}

function listCanonicalVideos(input: ListVideosQuery): VideosListResponseContract {
  const sort = normalizeSortField(input.sort);
  const dir = normalizeSortDirection(input.dir);
  const { whereClause, params } = buildCanonicalVideoWhere(input);
  const downloadedPredicate = input.downloaded === undefined ? "" : `
    AND ${input.downloaded ? "" : "NOT "}${videoDownloadedPredicateSql({ recordingAlias: "recording" })}
  `;
  const baseWhere = `${whereClause} ${downloadedPredicate}`;
  const [orderIndex, orderBy] = {
    name: ["idx_recordings_video_title", `recording.title ${dir}, recording.id ASC`],
    popularity: ["idx_recordings_video_popularity", `COALESCE(recording.popularity, 0) ${dir}, recording.id ASC`],
    scannedAt: ["idx_recordings_video_updated", `(recording.updated_at IS NULL) ASC, recording.updated_at ${dir}, recording.id ASC`],
    releaseDate: ["idx_recordings_video_release_date", `(recording.release_date IS NULL) ASC, recording.release_date ${dir}, recording.id ASC`],
  }[sort];
  // Walking the videos in order stops at a full page, but only pays when most of them pass the filters.
  const fewMatch = Boolean(input.search || input.provider || input.downloaded || input.locked);
  const candidates = db.prepare(`
    SELECT recording.id
    FROM Recordings recording ${fewMatch ? "" : `INDEXED BY ${orderIndex}`}
    ${baseWhere}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(...params, input.limit + 1, input.offset) as Array<{ id: number }>;
  const hasMore = candidates.splice(input.limit).length > 0;
  const candidateIds = candidates.map((candidate) => candidate.id);
  const candidateMarks = candidateIds.map(() => "?").join(", ");
  const detailRows = candidateIds.length === 0 ? [] : db.prepare(`
    SELECT *
    FROM (${getCanonicalVideoSelectSql(`WHERE recording.is_video = 1 AND recording.id IN (${candidateMarks})`)}) canonical_video
  `).all(...candidateIds) as (VideoRow & { downloaded?: number })[];
  const detailById = new Map(detailRows.map((row) => [Number(row.id), row]));
  const rows = candidates
    .map((candidate) => detailById.get(candidate.id))
    .filter((row): row is VideoRow & { downloaded?: number } => row != null);

  const offersByRecording = getGroupedVideoOfferRows(candidateIds.map(String));
  const items = rows.map((video) => mapVideoRow(
    video,
    Boolean(video.downloaded),
    offersByRecording.get(String(video.id)) || [],
    input.provider,
  ));

  return {
    items,
    limit: input.limit,
    offset: input.offset,
    hasMore,
  };
}

function getGroupedVideoOfferRows(recordingIds: string[]): Map<string, GroupedVideoOfferRow[]> {
  const result = new Map<string, GroupedVideoOfferRow[]>();
  if (recordingIds.length === 0) {
    return result;
  }

  const marks = recordingIds.map(() => "?").join(", ");
  const rows = db.prepare(`
    SELECT CAST(video_match.recording_id AS TEXT) AS recording_id,
           pi.provider, CAST(pi.provider_id AS TEXT) AS provider_id, pi.video_quality AS quality,
           pi.provider_url AS url
    FROM ProviderItems pi
    JOIN ProviderVideoMatches video_match
      ON video_match.provider_video_item_id = pi.id
     AND video_match.match_state = 'accepted'
    WHERE pi.entity_type = 'video'
      AND video_match.recording_id IN (${marks})
      AND (pi.availability IS NULL
           OR LOWER(CAST(pi.availability AS TEXT)) NOT IN ('0', 'false', 'unavailable', 'no', ''))
  `).all(...recordingIds) as GroupedVideoOfferRow[];

  const seen = new Set<string>();
  for (const row of rows) {
    const key = `${row.recording_id}\u0000${row.provider}\u0000${row.provider_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bucket = result.get(row.recording_id) || [];
    bucket.push(row);
    result.set(row.recording_id, bucket);
  }
  for (const bucket of result.values()) {
    bucket.sort((left, right) => compareVideoOffersByQualityThenProvider(
      { provider: left.provider, quality: left.quality, provider_id: left.provider_id },
      { provider: right.provider, quality: right.quality, provider_id: right.provider_id },
    ));
  }
  return result;
}

export function listVideos(input: ListVideosQuery): VideosListResponseContract {
  return listCanonicalVideos(input);
}

export function getVideoDetail(videoId: string): VideoDetailContract | null {
  // Accept either a canonical video recording id (/video/196) or a provider
  // video id (/video/64660138). The download queue links by provider id, so
  // resolve that to the recording id first — otherwise the queue's video link
  // 404s while the same video opens fine from the artist page.
  const recordingId = resolveVideoRecordingId(videoId);
  if (!recordingId) {
    return null;
  }

  const canonicalRow = db.prepare(`
    SELECT *
    FROM (${getCanonicalVideoSelectSql("WHERE recording.is_video = 1 AND recording.id = ?")}) canonical_video
  `).get(recordingId) as (VideoRow & { downloaded?: number }) | undefined;

  if (canonicalRow) {
    const detail = mapVideoDetail(canonicalRow, Boolean(canonicalRow.downloaded));
    detail.offers = getVideoProviderOffers(recordingId);
    detail.albums = getVideoAlbumRefs(recordingId);
    detail.placement = persistedPlacementForDetail(recordingId);
    detail.related_tracks = relatedTracksForVideoDetail(
      db,
      Number(recordingId),
      detail.placement?.inline_track_id,
    ).map((track) => ({
      id: track.id,
      title: track.title,
      album_title: track.albumTitle,
      album_id: track.albumId,
      edition_id: track.editionId,
      release_mbid: track.releaseMbid,
      edition_title: track.editionTitle,
      edition_disambiguation: track.editionDisambiguation,
      edition_date: track.editionDate,
      edition_country: track.editionCountry,
      edition_media_formats: track.editionMediaFormats,
      edition_track_count: track.editionTrackCount,
      placement_library_id: track.placementLibraryId,
      library_name: track.libraryName,
      representative: track.representative,
      track_number: track.trackNumber,
      volume_number: track.volumeNumber,
    }));
    return detail;
  }

  return null;
}

function preferredLibraryReleaseMbidSql(releaseGroupIdExpression: string): string {
  return `(
    SELECT selected_release.mbid
    FROM LibraryEditions library_release
    JOIN AlbumEditions selected_release
      ON selected_release.id = library_release.edition_id
    JOIN LibraryAlbums library_group
      ON library_group.library_id = library_release.library_id
     AND library_group.release_group_id = selected_release.release_group_id
    JOIN Libraries library
      ON library.id = library_release.library_id
     AND library.enabled = 1
    JOIN quality_profiles quality_profile
      ON quality_profile.id = library.quality_profile_id
    WHERE selected_release.release_group_id = ${releaseGroupIdExpression}
    ORDER BY
      CASE WHEN EXISTS (
        SELECT 1
        FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
        WHERE allowed.value = 'spatial'
      ) THEN 1 ELSE 0 END,
      library_release.updated_at DESC,
      library_release.id DESC
    LIMIT 1
  )`;
}

/**
 * Videos associated with an album (release group) for album-page UX.
 *
 * Sources (unioned, de-duped by video recording id):
 *  1. `provider_video_for` / `music_video_for` from a video → audio recording
 *     that appears on this RG
 *  2. Video recordings that themselves appear as tracks on this RG
 *
 * Track position prefers the selected nonspatial library edition (then any
 * selected spatial edition), followed by the richest and earliest edition.
 */
/**
 * The videos an Album or Edition page should show.
 *
 * Two entirely separate questions live in this file and must not be confused:
 *
 *   association — on which Album and Edition pages does this video appear?
 *   placement   — where does its one physical file go?
 *
 * Association is derived, many-to-many, and cheap: a canonical video belongs on
 * every Edition that either carries it as a Track outright, or carries a Track
 * for the exact audio Recording it is a video of. One official video therefore
 * appears on the original Album, the deluxe Edition, the Single and the
 * compilation — all of them, correctly, because the recording really is on all
 * of them.
 *
 * This used to end by asking `getVideoAlbumRefs(video)[0]` whether *this* album
 * was the video's single preferred one, and dropping the video otherwise. That
 * is a placement question — which album should host the file — and using it to
 * decide display meant a video vanished from four of the five pages it belongs
 * on. Placement is now `LibraryVideos.placement_*`, is reported alongside each
 * association rather than filtering it, and is chosen once per selected video.
 */
type AssociatedVideoRow = {
  id: string;
  title: string;
  video_variant: string | null;
  release_date: string | null;
  monitored: number | boolean | null;
  monitored_lock: number | boolean | null;
  explicit: number | boolean | null;
  provider: string | null;
  quality: string | null;
  provider_id: string | null;
  provider_url: string | null;
  downloaded: number;
  track_mbid: string | null;
  track_title: string | null;
  track_number: number | null;
  volume_number: number | null;
  audio_recording_mbid: string | null;
  placement_mode: "separated" | "inline" | null;
  placement_library_id: number | null;
  inline_track_id: number | null;
  inline_slot: "video" | "lyrics" | null;
  placement_selection_mode: "auto" | "manual" | null;
  preferred_offer_key: string | null;
};

/**
 * An Edition this Album is actually curating, when it curates any.
 *
 * MusicBrainz release groups routinely carry an Edition far richer than the one
 * a Library monitors — ABBA's *Voyage* has a two-disc pressing whose second
 * disc is a greatest-hits selection. Associating videos through *any* Edition
 * put "Dancing Queen" on the *Voyage* page and labelled it disc 2 track 1, a
 * disc the displayed Edition does not have; the same video then linked to a
 * track of an album the user was not looking at.
 *
 * So: prefer the monitored Editions, and fall back to every Edition only when
 * the Album is monitored nowhere — an unmonitored Album should still show what
 * exists rather than nothing.
 */
const CURATED_EDITION_PREDICATE = `(
  EXISTS (SELECT 1 FROM LibraryEditions curated WHERE curated.edition_id = ar.id)
  OR NOT EXISTS (
    SELECT 1
    FROM LibraryEditions any_curated
    JOIN AlbumEditions curated_edition ON curated_edition.id = any_curated.edition_id
    WHERE curated_edition.release_group_mbid = @releaseGroupMbid
  )
)`;

/**
 * One row shape for both association paths.
 *
 * `trackRecordingExpr` is the recording whose Track row supplies the page's
 * position label: the video itself for direct membership, the linked audio
 * Recording for a derived association.
 */
function associatedVideoSelectSql(input: {
  trackRecordingExpr: string;
  audioRecordingMbidExpr: string;
  editionScoped: boolean;
}): string {
  // Scoped to the requested album (and Edition, when asked), so the label
  // describes where the video is being shown rather than some other release.
  const editionFilter = input.editionScoped ? "AND ar.id = @editionId" : "";
  const trackScope = `
    FROM Tracks t
    JOIN AlbumEditions ar
      ON ar.id = t.album_edition_id
    WHERE ar.release_group_mbid = @releaseGroupMbid
      AND ${CURATED_EDITION_PREDICATE}
      ${editionFilter}
      AND t.recording_id = ${input.trackRecordingExpr}.id
  `;
  // Within the curated Editions the richest medium wins the label, then
  // disc/track order. This picks WHICH row labels the video on this page; it
  // never decides whether the video appears at all.
  const trackPickOrder = `
    ORDER BY
      COALESCE(ar.track_count, 0) DESC,
      COALESCE(ar.media_count, 0) DESC,
      CASE WHEN ar.date IS NULL THEN 1 ELSE 0 END,
      ar.date ASC,
      t.medium_position ASC,
      t.position ASC
    LIMIT 1
  `;
  return `
    SELECT
      CAST(video.id AS TEXT) AS id,
      ${videoDisplayTitleSql("video", "pi")} AS title,
      video.video_variant AS video_variant,
      CAST(video.release_date AS TEXT) AS release_date,
      ${monitoredVideoPredicate("video.id")} AS monitored,
      ${manuallySelectedVideoPredicate("video.id")} AS monitored_lock,
      CASE WHEN pi.explicit IS NULL THEN NULL ELSE pi.explicit END AS explicit,
      pi.provider AS provider,
      pi.video_quality AS quality,
      CAST(pi.provider_id AS TEXT) AS provider_id,
      pi.provider_url AS provider_url,
      CASE WHEN ${videoDownloadedPredicateSql({ recordingAlias: "video", providerItemAlias: "pi" })} THEN 1 ELSE 0 END AS downloaded,
      (SELECT t.mbid ${trackScope} ${trackPickOrder}) AS track_mbid,
      (SELECT COALESCE(NULLIF(TRIM(t.title), ''), ${input.trackRecordingExpr}.title)
         ${trackScope} ${trackPickOrder}) AS track_title,
      (SELECT t.position ${trackScope} ${trackPickOrder}) AS track_number,
      (SELECT t.medium_position ${trackScope} ${trackPickOrder}) AS volume_number,
      ${input.audioRecordingMbidExpr} AS audio_recording_mbid,
      -- The single physical destination, reported rather than used as a filter.
      placement.placement_mode AS placement_mode,
      placement.placement_library_id AS placement_library_id,
      placement.inline_track_id AS inline_track_id,
      placement.inline_slot AS inline_slot,
      placement.placement_selection_mode AS placement_selection_mode,
      placement.preferred_offer_key AS preferred_offer_key
  `;
}

/** The best available provider offer for a canonical video, as a join target. */
const PROVIDER_OFFER_JOIN = `
  LEFT JOIN ProviderItems pi
    ON pi.id = (
      SELECT candidate.id
      FROM ProviderVideoMatches candidate_match
      JOIN ProviderItems candidate
        ON candidate.id = candidate_match.provider_video_item_id
      WHERE candidate_match.recording_id = video.id
        AND candidate_match.match_state = 'accepted'
        AND candidate.entity_type = 'video'
        AND (
          candidate.availability IS NULL
          OR LOWER(CAST(candidate.availability AS TEXT))
             NOT IN ('0', 'false', 'unavailable', 'no', '')
        )
      ORDER BY
        CASE candidate_match.decision_source WHEN 'manual' THEN 0 ELSE 1 END,
        -- Prefer an offer that actually knows its resolution. MusicBrainz
        -- streaming-URL relations mint a provider video item from a link alone
        -- — right identity, no facts — and they carry a 0.98 confidence that
        -- outranked the provider-catalog offer for the same video. The catalog
        -- offer is the one that can say FHD, so a video the app could badge
        -- rendered with no quality at all.
        CASE WHEN NULLIF(TRIM(COALESCE(candidate.video_quality, '')), '') IS NULL THEN 1 ELSE 0 END,
        candidate_match.confidence DESC,
        candidate_match.updated_at DESC
      LIMIT 1
    )
  LEFT JOIN LibraryVideos placement
    ON placement.video_recording_id = video.id
   AND placement.id = (
     SELECT MIN(peer.id) FROM LibraryVideos peer
     WHERE peer.video_recording_id = video.id
   )
`;

/**
 * Videos to show for one Album, or for one Edition of it.
 *
 * Returns every valid association, deduplicated by canonical video Recording,
 * so the same video legitimately appears on several Album pages while owning
 * exactly one file.
 */
export function getAlbumAssociatedVideos(
  releaseGroupMbid: string,
  editionId?: number | null,
): AlbumAssociatedVideoContract[] {
  const rgMbid = String(releaseGroupMbid || "").trim();
  if (!rgMbid) return [];
  const editionScoped = editionId != null;
  const params = editionScoped
    ? { releaseGroupMbid: rgMbid, editionId }
    : { releaseGroupMbid: rgMbid };
  const editionFilter = editionScoped ? "AND ar.id = @editionId" : "";

  // (B) Derived: the video is a video OF an exact audio Recording that this
  // Edition carries. The live/studio gate stays on this path — a main video
  // must not follow live-marked audio — because the relation table can hold
  // rows written by looser earlier matchers.
  const mayFollowRelatedAudio = mainVideoMayFollowAudioRelationSql({
    videoVariantExpr: "video.video_variant",
    trackTitleExpr: "audio.title",
    recordingIdExpr: "audio.id",
    recordingMbidExpr: "audio.mbid",
  });
  const linkedViaRelation = db.prepare(`
    ${associatedVideoSelectSql({
      trackRecordingExpr: "audio",
      audioRecordingMbidExpr: "audio.mbid",
      editionScoped,
    })}
    FROM AlbumEditions ar
    JOIN Tracks t
      ON t.album_edition_id = ar.id
    JOIN Recordings audio
      ON audio.id = t.recording_id
    JOIN RecordingRelations rr
      ON rr.target_recording_id = audio.id
     AND rr.relation_type IN ('provider_video_for', 'music_video_for')
    JOIN Recordings video
      ON video.id = rr.source_recording_id
     AND video.is_video = 1
    ${PROVIDER_OFFER_JOIN}
    WHERE ar.release_group_mbid = @releaseGroupMbid
      AND ${CURATED_EDITION_PREDICATE}
      ${editionFilter}
      AND ${mayFollowRelatedAudio}
  `).all(params) as AssociatedVideoRow[];

  // (A) Direct: the video Recording is itself a canonical Track of the Edition.
  // This is the iTunes Festival shape — MusicBrainz represents the video tracks,
  // so no relation is needed for them to belong here.
  const onAlbumVideoTracks = db.prepare(`
    ${associatedVideoSelectSql({
      trackRecordingExpr: "video",
      audioRecordingMbidExpr: "CAST(NULL AS TEXT)",
      editionScoped,
    })}
    FROM AlbumEditions ar
    JOIN Tracks t
      ON t.album_edition_id = ar.id
    JOIN Recordings video
      ON video.id = t.recording_id
     AND video.is_video = 1
    ${PROVIDER_OFFER_JOIN}
    WHERE ar.release_group_mbid = @releaseGroupMbid
      AND ${CURATED_EDITION_PREDICATE}
      ${editionFilter}
  `).all(params) as AssociatedVideoRow[];

  // A video whose type is turned off in Settings, or that no library selected,
  // stays off the page — unless it is already on disk, because hiding a file the
  // user physically has is never right.
  const filtering = getConfigSection("filtering");
  const byId = new Map<string, AlbumAssociatedVideoContract>();
  const upsert = (row: AssociatedVideoRow, association: "direct" | "related_audio") => {
    const id = String(row.id);
    if (byId.has(id)) return;
    const isDownloaded = Boolean(row.downloaded);
    if (!isDownloaded) {
      if (!row.monitored) return;
      if (!isVideoVariantDownloadAllowed(row.video_variant, filtering)) return;
    }
    const coverArtUrl = videoCoverLocalUrl(id);
    const availableOffers = getAvailableVideoOfferRows(id);
    const selectedOffer = selectAssociatedVideoOffer(availableOffers, row.preferred_offer_key);
    byId.set(id, {
      id,
      title: row.title || "Unknown Video",
      cover: coverArtUrl,
      cover_id: coverArtUrl,
      cover_art_url: coverArtUrl,
      video_variant: row.video_variant ?? null,
      release_date: row.release_date ?? null,
      // These four fields are one atomic acquisition offer. Never combine the
      // selected provider with quality or a URL from a different matched item.
      // If a persisted selection is stale or malformed, fail closed instead of
      // quietly advertising an unrelated provider as the chosen source.
      provider: selectedOffer?.provider ?? null,
      quality: selectedOffer?.quality ?? null,
      provider_id: selectedOffer?.provider_id ?? null,
      provider_url: selectedOffer?.url ?? null,
      explicit: row.explicit == null ? undefined : Boolean(row.explicit),
      is_monitored: Boolean(row.monitored),
      monitored_lock: Boolean(row.monitored_lock),
      downloaded: isDownloaded,
      is_downloaded: isDownloaded,
      track_mbid: row.track_mbid ?? null,
      track_title: row.track_title ?? null,
      track_number: row.track_number == null ? null : Number(row.track_number),
      volume_number: row.volume_number == null ? null : Number(row.volume_number),
      audio_recording_mbid: row.audio_recording_mbid ?? null,
      association,
      placement: row.placement_mode == null ? null : {
        mode: row.placement_mode,
        placement_library_id: row.placement_library_id ?? null,
        inline_track_id: row.inline_track_id ?? null,
        inline_slot: row.inline_slot ?? null,
        selection_mode: row.placement_selection_mode ?? null,
      },
    });
  };

  // Direct membership first: when a video is a Track of this Edition, that Track
  // is the more accurate label than the linked audio track's position.
  for (const row of onAlbumVideoTracks) upsert(row, "direct");
  for (const row of linkedViaRelation) upsert(row, "related_audio");

  return [...byId.values()].sort((left, right) => {
    const leftVol = left.volume_number ?? 0;
    const rightVol = right.volume_number ?? 0;
    if (leftVol !== rightVol) return leftVol - rightVol;
    const leftTrack = left.track_number ?? Number.MAX_SAFE_INTEGER;
    const rightTrack = right.track_number ?? Number.MAX_SAFE_INTEGER;
    if (leftTrack !== rightTrack) return leftTrack - rightTrack;
    return String(left.title).localeCompare(String(right.title), undefined, { sensitivity: "base" });
  });
}

type AvailableVideoOfferRow = {
  provider: string;
  provider_id: string;
  quality: string | null;
  url: string | null;
};

function getAvailableVideoOfferRows(recordingId: string): AvailableVideoOfferRow[] {
  const rows = db.prepare(`
    SELECT
      pi.provider,
      CAST(pi.provider_id AS TEXT) AS provider_id,
      COALESCE(
        (
          SELECT NULLIF(TRIM(tf.quality), '')
          FROM TrackFiles tf
          WHERE tf.provider = pi.provider
            AND tf.provider_id = pi.provider_id
            AND (tf.provider_entity_type = 'video' OR tf.library_slot = 'video' OR tf.file_type = 'video')
            AND tf.quality IS NOT NULL
            AND TRIM(tf.quality) != ''
          ORDER BY tf.modified_at DESC
          LIMIT 1
        ),
        NULLIF(TRIM(pi.video_quality), '')
      ) AS quality,
      pi.provider_url AS url
    FROM ProviderItems pi
    JOIN ProviderVideoMatches video_match
      ON video_match.provider_video_item_id = pi.id
     AND video_match.match_state = 'accepted'
    WHERE pi.entity_type = 'video'
      AND (pi.availability IS NULL
           OR LOWER(CAST(pi.availability AS TEXT)) NOT IN ('0', 'false', 'unavailable', 'no', ''))
      AND video_match.recording_id = ?
  `).all(recordingId) as AvailableVideoOfferRow[];
  rows.sort((a, b) => compareVideoOffersByQualityThenProvider(
    { provider: a.provider, quality: a.quality, provider_id: a.provider_id },
    { provider: b.provider, quality: b.quality, provider_id: b.provider_id },
  ));
  return rows;
}

function selectAssociatedVideoOffer(
  offers: readonly AvailableVideoOfferRow[],
  preferredOfferKey: string | null,
): AvailableVideoOfferRow | null {
  if (!preferredOfferKey) return offers[0] ?? null;
  try {
    const parsed = JSON.parse(preferredOfferKey) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const provider = typeof parsed[0] === "string" ? parsed[0].trim().toLowerCase() : "";
    const providerId = typeof parsed[1] === "string" ? parsed[1].trim() : "";
    if (!provider || !providerId) return null;
    return offers.find((offer) =>
      offer.provider.trim().toLowerCase() === provider
      && offer.provider_id === providerId) ?? null;
  } catch {
    return null;
  }
}

/** All provider VIDEO offers for the canonical recording, preference-ordered. */
function getVideoProviderOffers(recordingId: string): VideoProviderOfferContract[] {
  const rows = getAvailableVideoOfferRows(recordingId);
  return rows.map((row) => {
    let canPreview = false;
    let canDownload = false;
    let connected = false;
    try {
      const provider = streamingProviderManager.getStreamingProvider(row.provider);
      connected = streamingProviderManager.canAccessMedia(row.provider);
      canPreview = connected && provider.capabilities.videoPreviews;
      canDownload = connected && provider.capabilities.videoDownloads;
    } catch {
      // Preserve stale offer provenance for display, but never advertise
      // actions until that provider is registered again.
    }
    return {
      provider: row.provider,
      provider_id: row.provider_id,
      quality: row.quality ?? null,
      url: row.url ?? null,
      available: connected,
      can_preview: canPreview,
      can_download: canDownload,
    };
  });
}

/**
 * Albums (release groups) this video appears on.
 *
 * Sources (unioned):
 *  1. Canonical release tracks pointing at this video recording (MB video tracks)
 *  2. Related audio recordings (`RecordingRelations.provider_video_for` /
 *     `music_video_for`) — album membership lives on the audio tracklist
 *     (YouTube ATV↔OMV counterparts, Apple/TIDAL title+duration links,
 *     MusicBrainz music-video relations, etc.)
 *
 * Provider video offers may carry stamped `release_group_mbid` /
 * `provider_album_id` after album refresh, but those are processing artifacts,
 * not native provider MB identity — Appears On follows catalog Tracks + the
 * audio relation instead.
 *
 * Track/disc position prefers the monitored/selected library release when present,
 * then richer multi-disc editions, then earliest date. Preferred album order:
 * studio Album/EP/Single > other > compilation > live; then wanted/monitored;
 * then largest track count (never let a larger compilation beat a studio album).
 */
function getVideoAlbumRefs(recordingId: string): VideoAlbumRefContract[] {
  // Main OMVs must not pull Appears On membership from live-marked audio
  // (title marker or live-album-only membership) via provider_video_for /
  // music_video_for. Live/lyric variants may still follow those links.
  // Video-as-track membership on a live compilation remains (ranked below studio).
  const mayFollowRelatedAudio = mainVideoMayFollowAudioRelationSql({
    videoVariantExpr: "video.video_variant",
    trackTitleExpr: "audio.title",
    recordingIdExpr: "audio.id",
    recordingMbidExpr: "audio.mbid",
  });
  const rows = db.prepare(`
    WITH source AS (
      SELECT ? AS recording_id, 0 AS is_related
      UNION
      SELECT audio.id, 1
      FROM RecordingRelations relation
      JOIN Recordings audio ON audio.id = relation.target_recording_id
      JOIN Recordings video ON video.id = relation.source_recording_id
      WHERE relation.source_recording_id = ?
        AND relation.relation_type IN ('provider_video_for', 'music_video_for')
        AND ${mayFollowRelatedAudio}
    ),
    -- One track per album: the video's own track before the related audio's,
    -- and the selected or richest edition before the earliest single.
    placed AS (
      SELECT
        ar.release_group_id,
        t.mbid AS track_mbid,
        t.position AS track_number,
        t.medium_position AS volume_number,
        COALESCE(
          NULLIF(ar.track_count, 0),
          (SELECT COUNT(*) FROM Tracks edition_track WHERE edition_track.album_edition_id = ar.id)
        ) AS track_count,
        COALESCE(NULLIF(ar.media_count, 0), 1) AS media_count,
        ROW_NUMBER() OVER (
          PARTITION BY ar.release_group_id
          ORDER BY
            source.is_related,
            COALESCE(ar.track_count, 0) DESC,
            COALESCE(ar.media_count, 0) DESC,
            CASE WHEN ar.mbid = ${preferredLibraryReleaseMbidSql("ar.release_group_id")} THEN 0 ELSE 1 END,
            ar.date IS NULL,
            ar.date,
            t.medium_position,
            t.position
        ) AS choice
      FROM source
      JOIN Tracks t ON t.recording_id = source.recording_id
      JOIN AlbumEditions ar ON ar.id = t.album_edition_id
    )
    SELECT
      a.mbid AS id,
      a.title,
      a.images AS album_images,
      EXISTS (
        SELECT 1
        FROM LibraryAlbums library_group
        JOIN Libraries library
          ON library.id = library_group.library_id
         AND library.enabled = 1
        WHERE library_group.release_group_id = a.id
      ) AS wanted,
      placed.track_mbid,
      placed.track_number,
      placed.volume_number,
      placed.track_count,
      placed.media_count
    FROM placed
    JOIN Albums a ON a.id = placed.release_group_id
    WHERE placed.choice = 1
    ORDER BY
      ${VIDEO_ALBUM_ASSOCIATION_KIND_SQL} ASC,
      wanted DESC,
      placed.track_count DESC,
      a.title COLLATE NOCASE ASC
  `).all(Number(recordingId), Number(recordingId)) as Array<{
    id: string;
    title: string;
    album_images: string | null;
    wanted: number;
    track_mbid: string | null;
    track_number: number | null;
    volume_number: number | null;
    track_count: number | null;
    media_count: number | null;
  }>;
  return rows.map((row) => {
    const coverArtUrl = albumCoverLocalUrl({
      albumMbid: row.id,
      images: imageContainerFromImagesColumn(row.album_images),
    });
    return {
      id: String(row.id),
      title: row.title,
      is_monitored: Boolean(row.wanted),
      cover_id: coverArtUrl,
      cover_art_url: coverArtUrl,
      track_mbid: row.track_mbid ?? null,
      track_number: row.track_number == null ? null : Number(row.track_number),
      volume_number: row.volume_number == null ? null : Number(row.volume_number),
      track_count: row.track_count == null || Number(row.track_count) <= 0
        ? null
        : Number(row.track_count),
      media_count: row.media_count == null || Number(row.media_count) <= 0
        ? null
        : Number(row.media_count),
    };
  });
}

export function getVideoFiles(videoId: string): LibraryFileContract[] {
  return db.prepare(`
    SELECT id, file_type, file_path, relative_path, filename, extension, quality, library_root, file_size,
      bitrate, sample_rate, bit_depth, channels, codec, video_codec, width, height, duration, source_provider
    FROM TrackFiles
    WHERE file_type = 'video' AND id IN (
      SELECT id FROM TrackFiles WHERE recording_id = @recordingId
      UNION
      SELECT file.id FROM Recordings recording
      JOIN TrackFiles file ON file.canonical_recording_mbid = recording.mbid
      WHERE recording.id = @recordingId
      UNION
      SELECT file.id FROM ProviderVideoMatches video_match
      JOIN ProviderItems item ON item.id = video_match.provider_video_item_id
      JOIN TrackFiles file ON file.provider = item.provider AND file.provider_entity_type = 'video'
        AND file.provider_id = item.provider_id
      WHERE video_match.recording_id = @recordingId AND video_match.match_state = 'accepted'
    )
    ORDER BY created_at DESC, id DESC
  `).all({ recordingId: resolveVideoRecordingId(videoId) }) as LibraryFileContract[];
}

function resolveVideoRecordingId(videoId: string): string | null {
  const direct = db.prepare(`
    SELECT id
    FROM Recordings
    WHERE is_video = 1
      AND (id = ? OR mbid = ?)
    LIMIT 1
  `).get(videoId, videoId) as { id?: number | string } | undefined;
  if (direct?.id != null) {
    return String(direct.id);
  }

  // Queue history used to deep-link by provider resource id. Resolve only
  // through accepted typed matches, and only when every candidate agrees.
  const matched = db.prepare(`
    SELECT CAST(video_match.recording_id AS TEXT) AS recording_id
    FROM ProviderItems provider_item
    JOIN ProviderVideoMatches video_match
      ON video_match.provider_video_item_id = provider_item.id
     AND video_match.match_state = 'accepted'
    JOIN Recordings recording
      ON recording.id = video_match.recording_id
     AND recording.is_video = 1
    WHERE provider_item.entity_type = 'video'
      AND provider_item.provider_id = CAST(? AS TEXT)
  `).all(videoId) as Array<{ recording_id: string }>;
  const distinct = new Set(
    matched
      .map((row) => String(row.recording_id || "").trim())
      .filter(Boolean),
  );
  return distinct.size === 1 ? [...distinct][0] : null;
}
