import { presentFailure } from "../commands/failure-presentation.js";
import { db } from "../../database.js";
import {
  attachStartedCommandPayloads,
  readQueuePage,
  WAIT_QUEUE_LIST_SQL,
  type QueuePageQuery,
  type QueuePageRawResult,
  type WaitQueueJoinedRow,
} from "./download-queue-reader.js";
import { planTrackDisplayQualitySql, variantDisplayQualitySql, variantTierRankSql } from "../../utils/display-quality-sql.js";
import { jsonList, SQL_JSON_LIST } from "../../utils/sql-id-list.js";
import { providerItemAvailableSql } from "./offer-availability.js";
import type {
  DownloadProgressContract,
  QueueItemContract,
  QueueListResponseContract,
  QueueStatusContract,
} from "../../contracts/status.js";
import { runRead } from "../database/read-workers.js";
import { providerAudioQualityRank } from "../providers/provider-offer-ranking.js";
import { downloadProcessor } from "./download-processor.js";
import { downloadEvents } from "./download-events.js";
import { DownloadWaitQueue } from "./download-wait-queue.js";
import {DOWNLOAD_COMMAND_NAMES, CommandNames} from "../commands/command-names.js";
import {CommandQueueManager} from "../commands/command-queue-manager.js";
import { appEvents, AppEvent } from "../commands/app-events.js";
import {
  albumCoverLocalUrl,
  configuredArtworkPreference,
  imageContainerFromImagesColumn,
  renderableProviderArtworkUrl,
  videoCoverLocalUrl,
} from "../metadata/media-cover-service.js";
import type {
  QueueHistoryMediaKindFilter,
  QueueHistoryOutcomeFilter,
} from "../../utils/queue-history-query.js";
import { compareVideoOffersByQualityThenProvider } from "../music/video-offer-resolver.js";
import { SharedRead } from "../../utils/shared-read.js";
import { formatDisambiguatedTitle } from "../../utils/display-title.js";
import { acquisitionWaitMessage } from "../music/acquisition-download-command.js";
import { normalizeProviderId } from "../providers/provider-auth-error.js";
import { authHoldMessages } from "../providers/provider-auth-state.js";

type QueueJobRow = {
  id: number;
  name: string;
  status: string;
  ref_id?: string | null;
  plan_id?: number | null;
  edition_id?: number | null;
  payload?: Record<string, unknown>;
  progress?: number;
  error?: string | null;
  created_at: string;
  updated_at?: string;
  started_at?: string | null;
  completed_at?: string | null;
};

type QueueMetadata = {
  title?: string | null;
  artist?: string | null;
  cover?: string | null;
  albumId?: string | null;
  albumTitle?: string | null;
  quality?: string | null;
};

type QueueTrackProgress = NonNullable<QueueItemContract["tracks"]>[number];

const QUEUE_HISTORY_STATUSES: Array<"completed" | "failed" | "cancelled"> = ["completed", "failed", "cancelled"];

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(",");
}

function getOptionalString(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  return null;
}

function resolveQueueItemContentType(job: QueueJobRow): QueueItemContract["type"] {
  if (job.name === CommandNames.DownloadVideo) {
    return "video";
  }

  if (job.name === CommandNames.DownloadAlbum) {
    return "album";
  }

  if (job.name === CommandNames.ImportDownload) {
    const payloadType = getOptionalString(job.payload?.type);
    if (payloadType === "video" || payloadType === "album") {
      return payloadType;
    }
  }

  return "track";
}

function getJobProviderId(job: QueueJobRow): string | null {
  return getOptionalString(job.payload?.providerId)
    ?? getOptionalString(job.ref_id);
}

function getProviderItemEntityTypes(contentType: QueueItemContract["type"]): string[] {
  if (contentType === "album") return ["release"];
  if (contentType === "video") return ["video"];
  return ["track"];
}

function parseProviderData(value: unknown): Record<string, unknown> {
  if (!value) {
    return {};
  }

  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  if (typeof value !== "string") {
    return {};
  }

  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function getOptionalNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeTrackStatus(value: unknown): QueueTrackProgress["status"] {
  return value === "downloading"
    || value === "completed"
    || value === "error"
    || value === "skipped"
    ? value
    : "queued";
}

function parseDownloadStateTracks(value: unknown): QueueItemContract["tracks"] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const tracks = value
    .map((track): QueueTrackProgress | null => {
      if (!track || typeof track !== "object") {
        return null;
      }
      const record = track as Record<string, unknown>;
      const title = getOptionalString(record.title);
      if (!title) {
        return null;
      }
      const trackNum = getOptionalNumber(record.trackNum);
      const volumeNum = getOptionalNumber(record.volumeNum);
      const providerTrackId = getOptionalString(record.providerTrackId);
      const rawImportStatus = getOptionalString(record.importStatus);
      const importStatus = rawImportStatus === "imported" || rawImportStatus === "missing" || rawImportStatus === "failed"
        ? rawImportStatus
        : undefined;
      const reason = getOptionalString(record.reason);
      return {
        title,
        trackNum: trackNum ?? undefined,
        volumeNum: volumeNum ?? undefined,
        status: normalizeTrackStatus(record.status),
        ...(importStatus ? { importStatus } : {}),
        ...(reason ? { reason } : {}),
        ...(providerTrackId ? { providerTrackId } : {}),
      };
    })
    .filter((track): track is QueueTrackProgress => track !== null);

  return tracks.length > 0 ? tracks : undefined;
}

function resetTracksForImport(tracks?: QueueItemContract["tracks"]): QueueItemContract["tracks"] | undefined {
  return tracks?.map((track) => ({
    ...track,
    status: track.status === "skipped" ? "skipped" : "queued",
  }));
}

/** The best quality among the tracks a download asks for. Its plan can be gone by the time it is history. */
function resolveOfferedQuality(payload: Record<string, unknown> | undefined): string | null {
  const provider = getOptionalString(payload?.provider);
  const offers = Array.isArray(payload?.trackOffers) ? payload.trackOffers as Array<{ quality?: unknown }> : [];
  return offers
    .map((offer) => getOptionalString(offer?.quality))
    .filter((quality): quality is string => Boolean(quality))
    .reduce<string | null>((best, quality) => (
      best && providerAudioQualityRank(provider, best) >= providerAudioQualityRank(provider, quality) ? best : quality
    ), null);
}

type QueueMetadataBatch = {
  artworkPreference: "canonical" | "provider";
  resolvedAlbumCovers: Map<string, string | null>;
  planQualities: Map<number, string>;
  canonicalAlbumMetadata: Map<number, QueueMetadata>;
  providerItemMetadata: Map<string, QueueMetadata>;
  videoRecordingIds: Map<string, string>;
  authHoldMessages: Map<string, string>;
};

function resolveAlbumImagesBatch(albumMbids: string[]): Map<string, string | null> {
  const unique = Array.from(new Set(albumMbids.filter(Boolean)));
  const result = new Map<string, string | null>();
  if (unique.length === 0) return result;
  const rows = db.prepare(`
    SELECT album.mbid, album.images
    FROM json_each(?) target
    CROSS JOIN Albums album ON album.mbid = target.value
  `).all(jsonList(unique)) as Array<{ mbid: string; images: string | null }>;
  for (const row of rows) {
    result.set(String(row.mbid), row.images ?? null);
  }
  return result;
}

function providerItemMetadataKey(provider: string, entityType: string, providerId: string): string {
  return `${provider}\0${entityType}\0${providerId}`;
}

function videoOfferKey(provider: string | null, providerId: string): string {
  return `${provider ?? ""}\0${providerId}`;
}

function resolvePlanQualitiesBatch(planIds: number[]): Map<number, string> {
  const unique = Array.from(new Set(planIds.filter((id) => Number.isFinite(id) && id > 0)));
  const result = new Map<number, string>();
  if (unique.length === 0) return result;
  const rows = db.prepare(`
    WITH ranked AS (
      SELECT
        headline_track.plan_id,
        ${planTrackDisplayQualitySql("headline_track", "headline_variant")} AS quality,
        ROW_NUMBER() OVER (
          PARTITION BY headline_track.plan_id
          ORDER BY
            ${variantTierRankSql("headline_variant")},
            headline_track.id
        ) AS rn
      FROM json_each(?) target
      CROSS JOIN AcquisitionPlanTracks headline_track
        ON headline_track.plan_id = target.value
      JOIN ProviderItemAudioVariants headline_variant
        ON headline_variant.id = headline_track.provider_audio_variant_id
    )
    SELECT plan_id, quality
    FROM ranked
    WHERE rn = 1
      AND quality IS NOT NULL
  `).all(jsonList(unique)) as Array<{ plan_id: number; quality: string }>;
  for (const row of rows) {
    if (row.quality) {
      result.set(Number(row.plan_id), row.quality);
    }
  }
  return result;
}

type CanonicalMatchCandidate = {
  matchId: number;
  providerId: string | null;
  decisionSource: string | null;
  confidence: number;
  metadata: QueueMetadata;
};

type CanonicalLookupRequest = {
  jobIndex: number;
  releaseGroupMbid: string | null;
  providerId: string | null;
  provider: string | null;
  acquisitionPlanId: number | null;
};

function resolveCanonicalAlbumMetadataBatch(
  requests: CanonicalLookupRequest[],
  artworkPreference: "canonical" | "provider",
): Map<number, QueueMetadata> {
  const result = new Map<number, QueueMetadata>();
  if (requests.length === 0) return result;

  const planIds = new Set<number>();
  const providerRequests = new Map<string, { p: string; i: string }>();
  const releaseGroupMbids = new Set<string>();
  for (const req of requests) {
    if (req.acquisitionPlanId != null && req.acquisitionPlanId > 0) {
      planIds.add(req.acquisitionPlanId);
    }
    if (req.provider && req.providerId) {
      providerRequests.set(`${req.provider}\0${req.providerId}`, { p: req.provider, i: req.providerId });
    }
    if (req.releaseGroupMbid) {
      releaseGroupMbids.add(req.releaseGroupMbid);
    }
  }

  const matchIdsByPlan = new Map<number, Set<number>>();
  const matchIdsByProvider = new Map<string, Set<number>>();
  const matchIdsByReleaseGroup = new Map<string, Set<number>>();
  const allMatchIds = new Set<number>();
  const addLink = <K>(map: Map<K, Set<number>>, key: K, matchId: number) => {
    const set = map.get(key) ?? new Set<number>();
    set.add(matchId);
    map.set(key, set);
    allMatchIds.add(matchId);
  };

  if (planIds.size > 0) {
    const rows = db.prepare(`
      SELECT plan_source.plan_id, plan_source.provider_edition_match_id AS match_id
      FROM json_each(?) req
      CROSS JOIN AcquisitionPlanSources plan_source
        ON plan_source.plan_id = req.value
    `).all(jsonList(Array.from(planIds))) as Array<{ plan_id: number; match_id: number }>;
    for (const row of rows) {
      addLink(matchIdsByPlan, Number(row.plan_id), Number(row.match_id));
    }
  }

  if (providerRequests.size > 0) {
    const rows = db.prepare(`
      SELECT item.provider, item.provider_id, edition_match.id AS match_id
      FROM json_each(?) req
      CROSS JOIN ProviderItems item
        ON item.provider = json_extract(req.value, '$.p')
       AND item.entity_type = 'release'
       AND item.provider_id = json_extract(req.value, '$.i')
      CROSS JOIN ProviderEditionMatches edition_match
        ON edition_match.provider_edition_item_id = item.id
      WHERE edition_match.match_state = 'accepted'
    `).all(JSON.stringify(Array.from(providerRequests.values()))) as Array<{
      provider: string;
      provider_id: string;
      match_id: number;
    }>;
    for (const row of rows) {
      addLink(matchIdsByProvider, `${row.provider}\0${row.provider_id}`, Number(row.match_id));
    }
  }

  if (releaseGroupMbids.size > 0) {
    const rows = db.prepare(`
      SELECT album.mbid AS release_group_mbid, edition_match.id AS match_id
      FROM json_each(?) req
      CROSS JOIN Albums album
        ON album.mbid = req.value
      CROSS JOIN AlbumEditions edition
        ON edition.release_group_id = album.id
      CROSS JOIN ProviderEditionMatches edition_match
        ON edition_match.edition_id = edition.id
      WHERE edition_match.match_state = 'accepted'
    `).all(jsonList(Array.from(releaseGroupMbids))) as Array<{
      release_group_mbid: string;
      match_id: number;
    }>;
    for (const row of rows) {
      addLink(matchIdsByReleaseGroup, row.release_group_mbid, Number(row.match_id));
    }
  }

  if (allMatchIds.size === 0) return result;

  const detailRows = db.prepare(`
    SELECT
      release_match.id AS match_id,
      release_match.decision_source,
      release_match.confidence,
      release_group.mbid AS release_group_mbid,
      release_group.title AS release_group_title,
      release_group.images AS release_group_images,
      COALESCE(canonical_credit.credited_name, artist.name) AS artist_name,
      provider_item.provider_id AS selected_provider_id,
      (
        SELECT ${variantDisplayQualitySql("variant")}
        FROM ProviderItemAudioVariants variant
        WHERE variant.provider_item_id = provider_item.id
          AND LOWER(CAST(variant.availability AS TEXT))
              NOT IN ('0', 'false', 'unavailable', 'no', '')
        ORDER BY
          ${variantTierRankSql("variant")},
          variant.id
        LIMIT 1
      ) AS selected_quality,
      provider_artist.title AS provider_artist_name,
      provider_item.title AS provider_title,
      COALESCE(provider_item.artwork_url, provider_item.cover_id) AS provider_cover,
      provider_item.cover_id AS provider_asset_id
    FROM ProviderEditionMatches release_match
    JOIN ProviderItems provider_item
      ON provider_item.id = release_match.provider_edition_item_id
    JOIN AlbumEditions release
      ON release.id = release_match.edition_id
    JOIN Albums release_group
      ON release_group.id = release.release_group_id
    LEFT JOIN ReleaseGroupArtistCredits canonical_credit
      ON canonical_credit.release_group_id = release_group.id
     AND canonical_credit.ordinal = 0
    LEFT JOIN ArtistMetadata artist
      ON artist.id = release_group.artist_metadata_id
    LEFT JOIN ProviderItemCredits provider_credit
      ON provider_credit.item_id = provider_item.id
     AND provider_credit.ordinal = 0
    LEFT JOIN ProviderItems provider_artist
      ON provider_artist.id = provider_credit.artist_item_id
    WHERE release_match.match_state = 'accepted'
      AND release_match.id IN ${SQL_JSON_LIST}
  `).all(jsonList(Array.from(allMatchIds))) as Array<{
    match_id: number;
    decision_source?: string | null;
    confidence?: number | null;
    release_group_mbid?: string | null;
    release_group_title?: string | null;
    release_group_images?: string | null;
    artist_name?: string | null;
    selected_provider_id?: string | null;
    selected_quality?: string | null;
    provider_title?: string | null;
    provider_cover?: string | null;
    provider_artist_name?: string | null;
    provider_asset_id?: string | null;
  }>;

  const candidatesById = new Map<number, CanonicalMatchCandidate>();
  for (const row of detailRows) {
    const cover = albumCoverLocalUrl({
      albumMbid: row.release_group_mbid,
      images: imageContainerFromImagesColumn(row.release_group_images),
      skipStoredImageLookup: true,
      artworkPreference,
    });
    candidatesById.set(Number(row.match_id), {
      matchId: Number(row.match_id),
      providerId: row.selected_provider_id ?? null,
      decisionSource: row.decision_source ?? null,
      confidence: Number(row.confidence ?? 0),
      metadata: {
        title: row.release_group_title ?? row.provider_title,
        artist: row.artist_name ?? row.provider_artist_name,
        cover: cover ?? row.provider_cover ?? row.provider_asset_id,
        albumId: row.release_group_mbid ?? null,
        albumTitle: row.release_group_title ?? null,
        quality: row.selected_quality,
      },
    });
  }

  for (const req of requests) {
    const planMatches = req.acquisitionPlanId != null ? matchIdsByPlan.get(req.acquisitionPlanId) : undefined;
    const candidateIds = new Set<number>();
    if (planMatches) {
      for (const id of planMatches) candidateIds.add(id);
    }
    if (req.provider && req.providerId) {
      const providerMatches = matchIdsByProvider.get(`${req.provider}\0${req.providerId}`);
      if (providerMatches) {
        for (const id of providerMatches) candidateIds.add(id);
      }
    }
    if (req.releaseGroupMbid) {
      const groupMatches = matchIdsByReleaseGroup.get(req.releaseGroupMbid);
      if (groupMatches) {
        for (const id of groupMatches) candidateIds.add(id);
      }
    }
    let best: CanonicalMatchCandidate | null = null;
    for (const id of candidateIds) {
      const candidate = candidatesById.get(id);
      if (!candidate) continue;
      if (!best) {
        best = candidate;
        continue;
      }
      const planDiff = (planMatches?.has(candidate.matchId) ? 0 : 1) - (planMatches?.has(best.matchId) ? 0 : 1);
      if (planDiff !== 0) {
        if (planDiff < 0) best = candidate;
        continue;
      }
      const providerDiff = (candidate.providerId === req.providerId ? 0 : 1) - (best.providerId === req.providerId ? 0 : 1);
      if (providerDiff !== 0) {
        if (providerDiff < 0) best = candidate;
        continue;
      }
      const manualDiff = (candidate.decisionSource === "manual" ? 0 : 1) - (best.decisionSource === "manual" ? 0 : 1);
      if (manualDiff !== 0) {
        if (manualDiff < 0) best = candidate;
        continue;
      }
      if (candidate.confidence !== best.confidence) {
        if (candidate.confidence > best.confidence) best = candidate;
        continue;
      }
      if (candidate.matchId < best.matchId) {
        best = candidate;
      }
    }
    if (best) {
      result.set(req.jobIndex, best.metadata);
    }
  }

  return result;
}

function resolveProviderItemMetadataBatch(
  requests: Array<{ provider: string; entityType: string; providerId: string }>,
  artworkPreference: "canonical" | "provider",
): Map<string, QueueMetadata> {
  const result = new Map<string, QueueMetadata>();
  const unique = new Map<string, { p: string; e: string; i: string }>();
  for (const req of requests) {
    unique.set(providerItemMetadataKey(req.provider, req.entityType, req.providerId), {
      p: req.provider,
      e: req.entityType,
      i: req.providerId,
    });
  }
  if (unique.size === 0) return result;

  const rows = db.prepare(`
    WITH ranked AS (
      SELECT
        provider_item.entity_type,
        provider_item.provider,
        provider_item.provider_id,
        provider_item.title,
        provider_artist.title AS provider_artist_name,
        COALESCE(
          provider_item.video_quality,
          ${variantDisplayQualitySql("provider_variant")}
        ) AS quality,
        provider_item.cover_id AS asset_id,
        COALESCE(provider_item.artwork_url, provider_item.cover_id) AS cover,
        COALESCE(direct_group.mbid, track_group.mbid) AS release_group_mbid,
        COALESCE(direct_release.mbid, track_release.mbid) AS release_mbid,
        COALESCE(direct_group.title, track_group.title) AS release_group_title,
        COALESCE(direct_group.images, track_group.images) AS release_group_images,
        artist.name AS artist_name,
        recording.id AS recording_id,
        track.title AS track_title,
        recording.title AS recording_title,
        ROW_NUMBER() OVER (
          PARTITION BY provider_item.provider, provider_item.entity_type, provider_item.provider_id
          ORDER BY
            CASE WHEN COALESCE(
              release_match.decision_source,
              track_match.decision_source,
              video_match.decision_source
            ) = 'manual' THEN 0 ELSE 1 END,
            COALESCE(
              release_match.confidence,
              track_match.confidence,
              video_match.confidence,
              0
            ) DESC,
            provider_item.updated_at DESC
        ) AS rn
      FROM json_each(?) req
      CROSS JOIN ProviderItems provider_item
        ON provider_item.provider = json_extract(req.value, '$.p')
       AND provider_item.entity_type = json_extract(req.value, '$.e')
       AND provider_item.provider_id = json_extract(req.value, '$.i')
      LEFT JOIN ProviderEditionMatches release_match
        ON provider_item.entity_type = 'release'
       AND release_match.provider_edition_item_id = provider_item.id
       AND release_match.match_state = 'accepted'
      LEFT JOIN AlbumEditions direct_release ON direct_release.id = release_match.edition_id
      LEFT JOIN Albums direct_group ON direct_group.id = direct_release.release_group_id
      LEFT JOIN ProviderTrackMatches track_match
        ON provider_item.entity_type = 'track'
       AND track_match.provider_track_item_id = provider_item.id
       AND track_match.match_state = 'accepted'
      LEFT JOIN ProviderEditionMembers member
        ON member.id = track_match.provider_edition_member_id
      LEFT JOIN Tracks track ON track.id = track_match.track_id
      LEFT JOIN AlbumEditions track_release ON track_release.id = track.album_edition_id
      LEFT JOIN Albums track_group ON track_group.id = track_release.release_group_id
      LEFT JOIN ProviderVideoMatches video_match
        ON provider_item.entity_type = 'video'
       AND video_match.provider_video_item_id = provider_item.id
       AND video_match.match_state = 'accepted'
      LEFT JOIN Recordings recording
        ON recording.id = COALESCE(video_match.recording_id, track_match.recording_id)
      LEFT JOIN ArtistMetadata artist
        ON artist.id = COALESCE(
          direct_group.artist_metadata_id,
          track_group.artist_metadata_id,
          recording.artist_metadata_id
        )
      LEFT JOIN ProviderItemCredits provider_credit
        ON provider_credit.item_id = provider_item.id
       AND provider_credit.ordinal = 0
      LEFT JOIN ProviderItems provider_artist
        ON provider_artist.id = provider_credit.artist_item_id
      LEFT JOIN ProviderItemAudioVariants provider_variant
        ON provider_variant.id = (
          SELECT candidate.id
          FROM ProviderItemAudioVariants candidate
          WHERE candidate.provider_item_id = provider_item.id
          ORDER BY
            CASE candidate.availability WHEN 'available' THEN 0 ELSE 1 END,
            candidate.id
          LIMIT 1
        )
      WHERE (
        track_match.id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM ProviderTrackMatches conflicting_match
          WHERE conflicting_match.provider_track_item_id = provider_item.id
            AND conflicting_match.match_state = 'accepted'
            AND conflicting_match.recording_id != track_match.recording_id
        )
      )
    )
    SELECT *
    FROM ranked
    WHERE rn = 1
  `).all(JSON.stringify(Array.from(unique.values()))) as Array<{
    entity_type: string;
    provider: string;
    provider_id: string;
    title?: string | null;
    provider_artist_name?: string | null;
    quality?: string | null;
    asset_id?: string | null;
    cover?: string | null;
    release_group_mbid?: string | null;
    release_mbid?: string | null;
    release_group_title?: string | null;
    release_group_images?: string | null;
    artist_name?: string | null;
    recording_id?: string | number | null;
    track_title?: string | null;
    recording_title?: string | null;
  }>;

  for (const row of rows) {
    const canonicalTitle = row.entity_type === "release"
      ? row.release_group_title
      : row.track_title ?? row.recording_title;
    // Videos with a stamped release_group_mbid must still use the video poster —
    // album Cover is cropped art and is wrong for DownloadVideo queue/history rows.
    const cover = row.entity_type === "video"
      ? videoCoverLocalUrl(row.recording_id)
      : row.release_group_mbid
        ? albumCoverLocalUrl({
            albumMbid: row.release_group_mbid,
            images: imageContainerFromImagesColumn(row.release_group_images),
            skipStoredImageLookup: true,
            artworkPreference,
          })
        : null;
    result.set(providerItemMetadataKey(row.provider, row.entity_type, row.provider_id), {
      title: canonicalTitle ?? row.title,
      artist: row.artist_name ?? row.provider_artist_name,
      cover: cover ?? row.cover ?? row.asset_id,
      albumId: row.release_group_mbid ?? row.release_mbid ?? null,
      albumTitle: row.release_group_title ?? null,
      quality: row.quality,
    });
  }
  return result;
}

function resolveVideoRecordingIdsBatch(
  requests: Array<{ provider: string | null; providerId: string }>,
): Map<string, string> {
  const result = new Map<string, string>();
  if (requests.length === 0) return result;

  const directRequests = new Map<string, { p: string; i: string }>();
  for (const req of requests) {
    if (req.provider && req.providerId) {
      directRequests.set(videoOfferKey(req.provider, req.providerId), { p: req.provider, i: req.providerId });
    }
  }
  if (directRequests.size > 0) {
    const rows = db.prepare(`
      SELECT
        item.provider,
        CAST(item.provider_id AS TEXT) AS provider_id,
        CAST(match.recording_id AS TEXT) AS recording_id
      FROM json_each(?) req
      CROSS JOIN ProviderItems item
        ON item.provider = json_extract(req.value, '$.p')
       AND item.entity_type = 'video'
       AND item.provider_id = json_extract(req.value, '$.i')
      JOIN ProviderVideoMatches match
        ON match.provider_video_item_id = item.id
       AND match.match_state = 'accepted'
      JOIN Recordings recording ON recording.id = match.recording_id
      WHERE ${providerItemAvailableSql("item.availability", "item.provider")}
    `).all(JSON.stringify(Array.from(directRequests.values()))) as Array<{
      provider: string;
      provider_id: string;
      recording_id: string;
    }>;
    for (const row of rows) {
      const key = videoOfferKey(row.provider, row.provider_id);
      if (!result.has(key) && row.recording_id) {
        result.set(key, String(row.recording_id));
      }
    }
  }

  const fallbackRefs = Array.from(new Set(
    requests
      .filter((req) => !result.has(videoOfferKey(req.provider, req.providerId)))
      .map((req) => req.providerId)
      .filter(Boolean),
  ));
  if (fallbackRefs.length > 0) {
    const offerRows = db.prepare(`
      WITH targets(ref, recording_id) AS (
        SELECT req.value, recording.id
        FROM json_each(?) req
        CROSS JOIN Recordings recording ON recording.id = req.value
        UNION
        SELECT req.value, recording.id
        FROM json_each(?) req
        CROSS JOIN Recordings recording ON recording.mbid = req.value
      )
      SELECT
        targets.ref,
        item.provider,
        CAST(item.provider_id AS TEXT) AS provider_id,
        item.video_quality AS quality,
        CAST(match.recording_id AS TEXT) AS recording_id
      FROM targets
      CROSS JOIN ProviderVideoMatches match
        ON match.recording_id = targets.recording_id
       AND match.match_state = 'accepted'
      JOIN ProviderItems item
        ON item.id = match.provider_video_item_id
       AND item.entity_type = 'video'
      WHERE ${providerItemAvailableSql("item.availability", "item.provider")}
    `).all(jsonList(fallbackRefs), jsonList(fallbackRefs)) as Array<{
      ref: string;
      provider: string;
      provider_id: string;
      quality: string | null;
      recording_id: string;
    }>;
    const grouped = new Map<string, typeof offerRows>();
    for (const row of offerRows) {
      const key = String(row.ref);
      const list = grouped.get(key) ?? [];
      list.push(row);
      grouped.set(key, list);
    }
    const preferredByRef = new Map<string, string>();
    for (const [ref, offers] of grouped) {
      offers.sort(compareVideoOffersByQualityThenProvider);
      if (offers[0]?.recording_id) {
        preferredByRef.set(ref, String(offers[0].recording_id));
      }
    }
    for (const req of requests) {
      const key = videoOfferKey(req.provider, req.providerId);
      if (!result.has(key)) {
        const preferred = preferredByRef.get(req.providerId);
        if (preferred) result.set(key, preferred);
      }
    }
  }

  return result;
}

function loadQueueMetadataBatch(jobs: QueueJobRow[]): QueueMetadataBatch {
  const artworkPreference = configuredArtworkPreference();
  const albumMbids: string[] = [];
  for (const job of jobs) {
    if (resolveQueueItemContentType(job) !== "album") continue;
    const resolved = job.payload?.resolved as Record<string, unknown> | undefined;
    const albumId = getOptionalString(
      job.payload?.album_id
      ?? job.payload?.albumId
      ?? job.payload?.releaseGroupMbid
      ?? resolved?.albumId,
    );
    if (albumId) albumMbids.push(albumId);
  }
  const albumImagesByMbid = resolveAlbumImagesBatch(albumMbids);
  const resolvedAlbumCovers = new Map<string, string | null>();
  for (const albumMbid of new Set(albumMbids)) {
    const storedImages = albumImagesByMbid.get(albumMbid) ?? null;
    resolvedAlbumCovers.set(
      albumMbid,
      albumCoverLocalUrl({
        albumMbid,
        images: imageContainerFromImagesColumn(storedImages),
        skipStoredImageLookup: true,
        artworkPreference,
      }),
    );
  }

  const planIds: number[] = [];
  const canonicalRequests: CanonicalLookupRequest[] = [];
  const providerRequests: Array<{ provider: string; entityType: string; providerId: string }> = [];
  const videoRequests: Array<{ provider: string | null; providerId: string }> = [];

  for (let index = 0; index < jobs.length; index += 1) {
    const job = jobs[index];
    const resolved = job.payload?.resolved as Record<string, unknown> | undefined;
    const contentType = resolveQueueItemContentType(job);
    const provider = getOptionalString(job.payload?.provider);
    const providerId = getJobProviderId(job);
    const title = getOptionalString(job.payload?.title) ?? getOptionalString(resolved?.title);
    const artist = getOptionalString(job.payload?.artist) ?? getOptionalString(resolved?.artist);
    let cover = getOptionalString(job.payload?.cover) ?? getOptionalString(resolved?.cover);
    const albumId = getOptionalString(
      job.payload?.album_id
      ?? job.payload?.albumId
      ?? job.payload?.releaseGroupMbid
      ?? resolved?.albumId,
    );
    if (albumId && contentType === "album") {
      cover = resolvedAlbumCovers.get(albumId) ?? cover;
    }
    const acquisitionPlanId = getOptionalNumber(job.payload?.acquisitionPlanId);
    const directQuality = getOptionalString(job.payload?.quality) ?? resolveOfferedQuality(job.payload);
    if (!directQuality && acquisitionPlanId != null && acquisitionPlanId > 0) {
      planIds.push(acquisitionPlanId);
    }
    const hasDisplayBasics = Boolean(title && artist);
    if (!hasDisplayBasics && (albumId || providerId || acquisitionPlanId != null)) {
      canonicalRequests.push({
        jobIndex: index,
        releaseGroupMbid: albumId,
        providerId,
        provider,
        acquisitionPlanId,
      });
    }
    if ((!hasDisplayBasics || !cover || !directQuality) && provider && providerId) {
      const entityType = getProviderItemEntityTypes(contentType)[0];
      if (entityType) {
        providerRequests.push({ provider, entityType, providerId });
      }
    }
    if (contentType === "video" && providerId) {
      const payloadRecordingId = getOptionalString(job.payload?.canonicalRecordingId)
        ?? getOptionalString(resolved?.canonicalRecordingId);
      if (!payloadRecordingId) {
        videoRequests.push({ provider, providerId });
      }
    }
  }

  return {
    artworkPreference,
    resolvedAlbumCovers,
    planQualities: resolvePlanQualitiesBatch(planIds),
    canonicalAlbumMetadata: resolveCanonicalAlbumMetadataBatch(canonicalRequests, artworkPreference),
    providerItemMetadata: resolveProviderItemMetadataBatch(providerRequests, artworkPreference),
    videoRecordingIds: resolveVideoRecordingIdsBatch(videoRequests),
    authHoldMessages: authHoldMessages(),
  };
}

function resolveCanonicalAlbumTracks(input: {
  releaseGroupMbid?: string | null;
  releaseMbid?: string | null;
  acquisitionPlanId?: number | null;
  libraryId?: number | null;
}): QueueItemContract["tracks"] | undefined {
  const releaseMbid = getOptionalString(input.releaseMbid);
  const releaseGroupMbid = getOptionalString(input.releaseGroupMbid);
  const acquisitionPlanId = getOptionalNumber(input.acquisitionPlanId);
  const libraryId = getOptionalNumber(input.libraryId);
  if (!releaseMbid && !releaseGroupMbid && !acquisitionPlanId) {
    return undefined;
  }

  const rows = acquisitionPlanId != null
    ? db.prepare(`
        SELECT track.title, recording.disambiguation, track.position, track.medium_position
        FROM AcquisitionPlanTracks plan_track
        JOIN Tracks track ON track.id = plan_track.track_id
        LEFT JOIN Recordings recording ON recording.id = track.recording_id
        WHERE plan_track.plan_id = ?
        ORDER BY track.medium_position, track.position, track.id
      `).all(acquisitionPlanId) as Array<{
        title?: string | null;
        disambiguation?: string | null;
        position?: number | null;
        medium_position?: number | null;
      }>
    : releaseMbid
    ? db.prepare(`
        SELECT track.title, recording.disambiguation, track.position, track.medium_position
        FROM Tracks track
        LEFT JOIN Recordings recording ON recording.id = track.recording_id
        WHERE track.release_mbid = ?
        ORDER BY track.medium_position ASC, track.position ASC, track.id ASC
      `).all(releaseMbid) as Array<{
        title?: string | null;
        disambiguation?: string | null;
        position?: number | null;
        medium_position?: number | null;
      }>
    : db.prepare(`
        SELECT track.title, recording.disambiguation, track.position, track.medium_position
        FROM Albums release_group
        JOIN AlbumEditions release
          ON release.release_group_id = release_group.id
        JOIN LibraryEditions library_release
          ON library_release.edition_id = release.id
         AND (? IS NULL OR library_release.library_id = ?)
        JOIN Tracks track
          ON track.album_edition_id = release.id
        LEFT JOIN Recordings recording ON recording.id = track.recording_id
        WHERE release_group.mbid = ?
        ORDER BY
          library_release.updated_at DESC,
          track.medium_position,
          track.position,
          track.id
      `).all(
        libraryId,
        libraryId,
        releaseGroupMbid,
      ) as Array<{
        title?: string | null;
        disambiguation?: string | null;
        position?: number | null;
        medium_position?: number | null;
      }>;

  const tracks = rows
    .map((row, index): QueueTrackProgress | null => {
      const title = getOptionalString(row.title);
      return title ? {
        title: formatDisambiguatedTitle(title, row.disambiguation, "Unknown Track"),
        trackNum: getOptionalNumber(row.position) ?? index + 1,
        volumeNum: getOptionalNumber(row.medium_position) ?? undefined,
        status: "queued",
      } : null;
    })
    .filter((track): track is QueueTrackProgress => track !== null);

  return tracks.length > 0 ? tracks : undefined;
}

function resolveQueueItemTracks(
  job: QueueJobRow,
  downloadState: Record<string, unknown>,
  contentType: QueueItemContract["type"],
): QueueItemContract["tracks"] | undefined {
  const directTracks = parseDownloadStateTracks(downloadState.tracks);
  if (directTracks) {
    return directTracks;
  }

  if (job.name === CommandNames.ImportDownload) {
    const originalJobId = getOptionalNumber(job.payload?.originalJobId);
    const originalJob = originalJobId ? CommandQueueManager.get(originalJobId) as unknown as QueueJobRow | null : null;
    const originalDownloadState = (originalJob?.payload?.downloadState as Record<string, unknown> | undefined) ?? {};
    const originalTracks = resetTracksForImport(parseDownloadStateTracks(originalDownloadState.tracks));
    if (originalTracks?.length) {
      return originalTracks;
    }

    if (contentType === "album") {
      return resolveCanonicalAlbumTracks({
        releaseGroupMbid: getOptionalString(job.payload?.releaseGroupMbid),
        releaseMbid: getOptionalString(job.payload?.releaseMbid),
        acquisitionPlanId: getOptionalNumber(job.payload?.acquisitionPlanId),
        libraryId: getOptionalNumber(job.payload?.libraryId),
      });
    }
  }

  return undefined;
}

function parsePayloadValue(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function waitRowToQueueJob(row: WaitQueueJoinedRow): QueueJobRow {
  const waitPayload = parsePayloadValue(row.wait_payload);
  const commandPayload = parsePayloadValue(row.command_payload);
  const payload: Record<string,unknown> = {
    ...waitPayload,
    ...commandPayload,
    provider: row.provider ?? commandPayload.provider ?? waitPayload.provider,
    providerId: row.provider_id ?? commandPayload.providerId ?? waitPayload.providerId,
    title: row.media_kind === "album" && row.edition_title
      ? formatDisambiguatedTitle(row.edition_title, row.edition_disambiguation)
      : row.title ?? commandPayload.title ?? waitPayload.title,
    artist: row.artist ?? commandPayload.artist ?? waitPayload.artist,
    cover: row.cover ?? commandPayload.cover ?? waitPayload.cover,
    quality: row.quality ?? commandPayload.quality ?? waitPayload.quality,
    slot: row.slot ?? commandPayload.slot ?? waitPayload.slot,
    album_id: row.album_id ?? commandPayload.album_id ?? waitPayload.album_id,
    albumId: row.album_id ?? commandPayload.albumId ?? waitPayload.albumId,
    artist_id: row.artist_id ?? commandPayload.artist_id ?? waitPayload.artist_id,
    artistId: row.artist_id ?? commandPayload.artistId ?? waitPayload.artistId,
  };
  if (row.command_id === null) {
    if (row.plan_id !== null) payload.acquisitionPlanId = row.plan_id;
    // A waiting request has no running attempt. Keep persisted recovery evidence
    // intact, but do not advertise its old active track, rate or status message.
    const saved=parsePayloadValue(payload.downloadState);
    if (Object.keys(saved).length) {
      const display={...saved,state:"queued"} as Record<string,unknown>;
      for (const key of ["statusMessage","currentTrack","currentProviderTrackId","currentTrackNum",
        "currentVolumeNum","trackProgress","trackStatus","speed","eta"]) delete display[key];
      if (Array.isArray(saved.tracks)) display.tracks=saved.tracks.map(value=>{
        if (!value || typeof value!=="object" || Array.isArray(value)) return value;
        const track=value as Record<string,unknown>;
        return track.status==="downloading" || track.status==="importing" ? {...track,status:"queued"} : track;
      });
      payload.downloadState=display;
    }
  }
  const status = row.command_status === "started" || row.command_status === "failed"
    ? row.command_status
    : "queued";

  return {
    id: Number(row.id),
    name: row.command_name,
    status,
    ref_id: row.ref_key,
    plan_id: row.plan_id ?? null,
    edition_id: row.edition_id ?? null,
    payload,
    progress: typeof row.command_progress === "number" ? row.command_progress : 0,
    error: row.command_error,
    created_at: row.created_at,
    updated_at: row.command_updated_at ?? row.updated_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
  };
}

const WAIT_QUEUE_ORDER_SQL = `
  ORDER BY
    CASE
      WHEN c.status = 'started' THEN 0
      ELSE 1
    END,
    dq.queue_order ASC,
    dq.id ASC
`;

type QueueHistoryQueryFilters = {
  outcomes?: readonly QueueHistoryOutcomeFilter[];
  mediaKinds?: readonly QueueHistoryMediaKindFilter[];
};

type QueueHistoryPageQuery = QueueHistoryQueryFilters & { limit: number; offset: number };

/** Outcome bucket used by history filters (matches app queueHistoryFilters). */
function queueHistoryOutcomeBucketSql(): string {
  return `
    CASE
      WHEN jq.status = 'failed' THEN 'failed'
      WHEN jq.status = 'completed'
        AND json_extract(jq.payload, '$.downloadState.outcome') = 'completedWithWarning'
        THEN 'warning'
      WHEN jq.status = 'completed' THEN 'completed'
      ELSE 'other'
    END
  `;
}

/**
 * Media-kind / library-slot bucket for history filters.
 * Videos win over slot; unset album/track slot defaults to stereo.
 */
function queueHistoryMediaKindSql(): string {
  return `
    CASE
      WHEN jq.name = '${CommandNames.DownloadVideo}' THEN 'video'
      WHEN jq.name = '${CommandNames.ImportDownload}'
        AND lower(coalesce(json_extract(jq.payload, '$.type'), '')) = 'video'
        THEN 'video'
      WHEN lower(coalesce(
        json_extract(jq.payload, '$.slot'),
        json_extract(jq.payload, '$.librarySlot'),
        'stereo'
      )) = 'spatial' THEN 'spatial'
      WHEN lower(coalesce(
        json_extract(jq.payload, '$.slot'),
        json_extract(jq.payload, '$.librarySlot'),
        'stereo'
      )) = 'video' THEN 'video'
      ELSE 'stereo'
    END
  `;
}

function buildLogicalHistoryQuery(
  filters: QueueHistoryQueryFilters = {},
): { whereSql: string; params: unknown[] } {
  const outcomes = filters.outcomes ?? [];
  const wantsFailed = outcomes.includes("failed");
  const wantsCompleted = outcomes.includes("completed");
  const wantsWarning = outcomes.includes("warning");
  const statuses: Array<"completed" | "failed" | "cancelled"> = outcomes.length === 0
    ? QUEUE_HISTORY_STATUSES
    : [
      ...(wantsCompleted || wantsWarning ? ["completed" as const] : []),
      ...(wantsFailed ? ["failed" as const] : []),
    ];

  const literals = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
  const clauses: string[] = [
    // The WHERE clause of idx_commands_download_history, word for word: SQLite
    // compares the text and does not see that a reordered list means the same.
    "jq.name IN ('DownloadAlbum', 'DownloadTrack', 'DownloadVideo', 'ImportDownload')",
    "jq.status IN ('completed', 'failed', 'cancelled')",
    ...(outcomes.length > 0 ? [`jq.status IN (${literals(statuses)})`] : []),
  ];
  const params: unknown[] = [];
  // The current single-command download→import lifecycle creates no separate
  // ImportDownload rows. Avoid 100k redundant anti-join probes in that common
  // case; when legacy/test rows do exist, the generated original_job_id index
  // makes the exact collapse link cheap.
  const hasSeparateImportRows = db.prepare(`
    SELECT 1
    FROM commands
    WHERE name = ?
    LIMIT 1
  `).get(CommandNames.ImportDownload) != null;
  if (hasSeparateImportRows) {
    const downloadTypeSql = placeholders(DOWNLOAD_COMMAND_NAMES);
    clauses.push(`NOT (
      jq.name IN (${downloadTypeSql})
      AND EXISTS (
        SELECT 1
        FROM commands import_job
        WHERE import_job.name = ?
          AND import_job.original_job_id = jq.id
      )
    )`);
    params.push(...DOWNLOAD_COMMAND_NAMES, CommandNames.ImportDownload);
  }

  // Only inspect JSON payload when distinguishing clean completed vs warning.
  const needsOutcomePayloadCheck = outcomes.length > 0 && !(wantsCompleted && wantsWarning) && (wantsCompleted || wantsWarning);
  if (needsOutcomePayloadCheck) {
    clauses.push(`(${queueHistoryOutcomeBucketSql()}) IN (${placeholders(outcomes)})`);
    params.push(...outcomes);
  }

  const mediaKinds = filters.mediaKinds ?? [];
  if (mediaKinds.length > 0) {
    clauses.push(`(${queueHistoryMediaKindSql()}) IN (${placeholders(mediaKinds)})`);
    params.push(...mediaKinds);
  }

  return {
    whereSql: clauses.join("\n      AND "),
    params,
  };
}

function buildProgressFromQueueItem(item: QueueItemContract): DownloadProgressContract | null {
  const derivedState = item.state
    ?? (item.status === "failed"
      ? (item.stage === "import" ? "importFailed" : "failed")
      : item.stage === "import"
        ? (item.status === "started" || item.status === "downloading" ? "importing" : "importPending")
        : item.status === "completed"
          ? "completed"
          : item.status === "started" || item.status === "downloading"
            ? "downloading"
            : "queued");

  const hasPersistedState =
    item.currentFileNum !== undefined ||
    item.totalFiles !== undefined ||
    item.currentTrack !== undefined ||
    item.currentProviderTrackId !== undefined ||
    item.currentTrackNum !== undefined ||
    item.currentVolumeNum !== undefined ||
    item.trackProgress !== undefined ||
    item.trackStatus !== undefined ||
    item.statusMessage !== undefined ||
    item.state !== undefined ||
    (Array.isArray(item.tracks) && item.tracks.length > 0);

  if (!hasPersistedState && item.progress <= 0 && item.status === "queued" && item.stage !== "import") {
    return null;
  }

  const providerId = item.providerId ?? "";
  if (!providerId) {
    return null;
  }

  return {
    jobId: item.id,
    providerId,
    type: item.type,
    quality: item.quality ?? null,
    title: item.title,
    artist: item.artist,
    cover: item.cover ?? null,
    progress: item.progress ?? 0,
    speed: item.speed,
    eta: item.eta,
    totalFiles: item.totalFiles,
    currentFileNum: item.currentFileNum,
    currentTrack: item.currentTrack,
    currentProviderTrackId: item.currentProviderTrackId,
    currentTrackNum: item.currentTrackNum,
    currentVolumeNum: item.currentVolumeNum,
    trackProgress: item.trackProgress,
    trackStatus: item.trackStatus,
    statusMessage: item.statusMessage ?? (item.stage === "import" && derivedState === "importPending" ? "Waiting to import" : undefined),
    state: derivedState,
    tracks: item.tracks,
    size: item.size,
    sizeleft: item.sizeleft,
  };
}

export class DownloadQueueQueryService {
  // The dashboard polls queue/history/status every few seconds per client, and
  // each rebuild parses command payloads and runs several queries. Serving a
  // short-lived snapshot collapses concurrent pollers into at most one DB pass
  // per TTL. Structural changes (add/terminal-status/delete/clear/pause) burst
  // the cache; per-second progress ticks intentionally ride the TTL because
  // the SSE progress stream already delivers those live.
  private static readonly SNAPSHOT_TTL_MS = 1_500;
  private static snapshotCache = new Map<string, SharedRead<any>>();
  private static snapshotEventsSubscribed = false;

  static invalidateSnapshots(): void {
    for (const snapshot of this.snapshotCache.values()) snapshot.clear();
  }

  private static getSnapshot<T>(key: string, build: () => Promise<T>): Promise<T> {
    this.ensureSnapshotInvalidation();

    let snapshot = this.snapshotCache.get(key);
    if (!snapshot) {
      // Pages are keyed by limit/offset; anything beyond a handful of keys is
      // a scripted client. Reset rather than grow unbounded.
      if (this.snapshotCache.size > 32) this.snapshotCache.clear();
      snapshot = new SharedRead(this.SNAPSHOT_TTL_MS, build);
      this.snapshotCache.set(key, snapshot);
    }
    return snapshot.get();
  }

  private static ensureSnapshotInvalidation(): void {
    if (this.snapshotEventsSubscribed) {
      return;
    }
    this.snapshotEventsSubscribed = true;

    const invalidate = () => this.invalidateSnapshots();

    appEvents.on(AppEvent.COMMAND_ADDED, invalidate);
    appEvents.on(AppEvent.COMMAND_DELETED, invalidate);
    appEvents.on(AppEvent.QUEUE_CLEARED, invalidate);
    appEvents.on(AppEvent.COMMAND_UPDATED, (event) => {
      // Progress ticks arrive as status "started" once per job per second;
      // only genuine transitions need an immediate rebuild.
      if (event.status !== 'started') {
        invalidate();
      }
    });
    downloadEvents.on('queue-status', invalidate);
    downloadEvents.on('started', invalidate);
  }

  static async getQueueStatus(): Promise<QueueStatusContract> {
    const stats = await this.getSnapshot("status-stats", () => runRead("queueCounts"));
    return {
      ...downloadProcessor.getStatus(),
      downloadsDisabled: process.env.DISCOGENIUS_DISABLE_DOWNLOADS === "1",
      stats,
    };
  }

  static getQueueCounts(): QueueStatusContract["stats"] {
    const counts = ((CommandQueueManager.getStats() as Array<{
      name?: string;
      type?: string;
      status: string;
      count: number;
    }>) ?? []).map((row) => ({
      type: row.type ?? row.name ?? "",
      status: row.status,
      count: row.count,
    }));
    for (const [name, count] of DownloadWaitQueue.countUnclaimedByCommandName()) {
      const existing = counts.find((row) => row.type === name && row.status === "queued");
      if (existing) {
        existing.count = count;
      } else {
        counts.push({ type: name, status: "queued", count });
      }
    }
    return counts;
  }

  private static mapRawQueuePage(raw: QueuePageRawResult): QueueListResponseContract {
    const jobs = raw.rows.map((row) => waitRowToQueueJob(row));
    const queuePositionById = new Map<number, number>(raw.queuePositionEntries);
    const batch = loadQueueMetadataBatch(jobs);
    const items = jobs.map((job, index) => this.mapDownloadQueueJob(job, queuePositionById.get(job.id), batch, index));

    return {
      items,
      total: raw.total,
      limit: raw.limit,
      offset: raw.offset,
      hasMore: raw.hasMore,
      nextCursor: raw.nextCursor,
    };
  }

  static getQueue(params: QueuePageQuery): QueueListResponseContract {
    return this.mapRawQueuePage(readQueuePage(db, params));
  }

  static getQueueAsync(params: QueuePageQuery): Promise<QueueListResponseContract> {
    const key = `queue:${params.limit}:${params.offset ?? 0}:${params.cursor ?? ""}:${params.status ?? ""}:${params.provider ?? ""}:${params.album ?? ""}`;
    return this.getSnapshot(key, () => runRead("queuePage", params));
  }

  static getQueueHistoryAsync(params: QueueHistoryPageQuery): Promise<QueueListResponseContract> {
    const outcomesKey = (params.outcomes ?? []).slice().sort().join(",");
    const mediaKindsKey = (params.mediaKinds ?? []).slice().sort().join(",");
    return this.getSnapshot(
      `history:${params.limit}:${params.offset}:${outcomesKey}:${mediaKindsKey}`,
      () => runRead("queueHistory", params),
    );
  }

  static getQueueHistory(params: QueueHistoryPageQuery): QueueListResponseContract {
    const logicalHistory = buildLogicalHistoryQuery({
      outcomes: params.outcomes,
      mediaKinds: params.mediaKinds,
    });
    const totalRow = db.prepare(`
      SELECT COUNT(*) AS count
      FROM commands jq
      WHERE ${logicalHistory.whereSql}
    `).get(...logicalHistory.params) as { count?: number } | undefined;
    const total = Number(totalRow?.count || 0);

    const rows = db.prepare(`
      SELECT jq.id
      FROM commands jq INDEXED BY idx_commands_download_history
      WHERE ${logicalHistory.whereSql}
      ORDER BY
        REPLACE(SUBSTR(COALESCE(jq.completed_at, jq.updated_at, jq.started_at, jq.created_at), 1, 19), 'T', ' ') DESC,
        jq.id DESC
      LIMIT ? OFFSET ?
    `).all(...logicalHistory.params, params.limit, params.offset) as Array<{ id: number }>;

    let jobs: QueueJobRow[] = [];
    if (rows.length > 0) {
      const ids = rows.map((row) => Number(row.id));
      const fetched = db.prepare(`
        SELECT id, name, ref_id, payload, status, progress, error,
               created_at, updated_at, started_at, completed_at
        FROM commands
        WHERE id IN (${placeholders(ids)})
      `).all(...ids) as Array<Omit<QueueJobRow, "payload"> & { payload: unknown }>;
      const byId = new Map<number, QueueJobRow>();
      for (const row of fetched) {
        byId.set(Number(row.id), {
          ...row,
          payload: parseProviderData(row.payload),
        });
      }
      jobs = ids
        .map((id) => byId.get(id))
        .filter((job): job is QueueJobRow => job != null);
    }

    const batch = loadQueueMetadataBatch(jobs);
    return {
      items: jobs.map((job, index) => this.mapDownloadQueueJob(job, undefined, batch, index)),
      total,
      limit: params.limit,
      offset: params.offset,
      hasMore: params.offset + jobs.length < total,
    };
  }

  /**
   * Initial payload for the SSE progress stream. Only running jobs belong here;
   * the queue and history endpoints carry everything else.
   */
  static getActiveProgress(): DownloadProgressContract[] {
    const rows = db.prepare(`
      ${WAIT_QUEUE_LIST_SQL}
      WHERE c.status = 'started'
      ${WAIT_QUEUE_ORDER_SQL}
      LIMIT 50
    `).all() as WaitQueueJoinedRow[];
    attachStartedCommandPayloads(db, rows);

    const jobs = rows.map((row) => waitRowToQueueJob(row));
    const batch = loadQueueMetadataBatch(jobs);
    return jobs
      .map((job, index) => buildProgressFromQueueItem(this.mapDownloadQueueJob(job, undefined, batch, index)))
      .filter((item): item is DownloadProgressContract => item !== null);
  }

  static mapDownloadQueueJob(
    job: QueueJobRow,
    queuePosition?: number,
    batch?: QueueMetadataBatch,
    batchIndex = 0,
  ): QueueItemContract {
    const metadataBatch = batch ?? loadQueueMetadataBatch([job]);
    const downloadState = (job.payload?.downloadState as Record<string, unknown> | undefined) ?? {};
    const contentType = resolveQueueItemContentType(job);
    const provider = getOptionalString(job.payload?.provider);
    const providerId = getJobProviderId(job);
    const resolved = job.payload?.resolved as Record<string, unknown> | undefined;

    let title = getOptionalString(job.payload?.title)
      ?? getOptionalString(resolved?.title)
      ?? undefined;
    let artist = getOptionalString(job.payload?.artist)
      ?? getOptionalString(resolved?.artist)
      ?? undefined;
    let cover = getOptionalString(job.payload?.cover)
      ?? getOptionalString(resolved?.cover);
    let albumId = getOptionalString(
      job.payload?.album_id
      ?? job.payload?.albumId
      ?? job.payload?.releaseGroupMbid
      ?? resolved?.albumId,
    );
    let albumTitle = getOptionalString(
      job.payload?.album_title
      ?? job.payload?.albumTitle
      ?? resolved?.albumTitle,
    );
    const acquisitionPlanId = getOptionalNumber(job.payload?.acquisitionPlanId);
    let quality = getOptionalString(job.payload?.quality)
      ?? resolveOfferedQuality(job.payload)
      ?? (acquisitionPlanId != null ? metadataBatch.planQualities.get(acquisitionPlanId) ?? null : null);
    const slot = getOptionalString(job.payload?.slot)
      ?? getOptionalString(job.payload?.librarySlot)
      ?? null;
    const tracks = resolveQueueItemTracks(job, downloadState, contentType);

    // Point album items at the internal media-cover proxy — the same source the
    // library grid, artist page and album page use — instead of the raw provider
    // asset id from the payload. This keeps artwork handling in one place (the
    // backend proxy fetches/caches/resizes) and gives the queue the resized UI
    // image rather than a bare id the frontend can't render.
    if (albumId && contentType === "album") {
      cover = metadataBatch.resolvedAlbumCovers.get(albumId) ?? cover;
    }
    const hasDisplayBasics = Boolean(title && artist);
    const canonicalMetadata = hasDisplayBasics
      ? null
      : metadataBatch.canonicalAlbumMetadata.get(batchIndex) ?? null;
    const entityType = getProviderItemEntityTypes(contentType)[0];
    const providerItemMetadata = (!hasDisplayBasics || !cover || !quality) && provider && providerId && entityType
      ? metadataBatch.providerItemMetadata.get(providerItemMetadataKey(provider, entityType, providerId)) ?? null
      : null;
    if (canonicalMetadata || providerItemMetadata) {
      // Album metadata fills album_title/cover, not the row title of a track/video.
      if (contentType === "album") {
        title ||= canonicalMetadata?.title ?? providerItemMetadata?.title ?? undefined;
      } else {
        title ||= providerItemMetadata?.title ?? undefined;
      }
      artist ||= canonicalMetadata?.artist ?? providerItemMetadata?.artist ?? undefined;
      cover ||= canonicalMetadata?.cover ?? providerItemMetadata?.cover ?? null;
      albumId ||= canonicalMetadata?.albumId ?? providerItemMetadata?.albumId ?? null;
      albumTitle ||= canonicalMetadata?.albumTitle ?? canonicalMetadata?.title ?? providerItemMetadata?.albumTitle ?? null;
      quality ||= providerItemMetadata?.quality ?? canonicalMetadata?.quality ?? null;
    }
    // Prefer the video poster over any album art gap-fill or stale payload cover.
    let mediaId: string | null = null;
    if (contentType === "video") {
      mediaId = getOptionalString(job.payload?.canonicalRecordingId)
        ?? getOptionalString(resolved?.canonicalRecordingId)
        ?? (providerId ? metadataBatch.videoRecordingIds.get(videoOfferKey(provider, providerId)) ?? null : null);
      cover = videoCoverLocalUrl(mediaId) ?? cover;
    }

    return {
      id: job.id,
      provider: getOptionalString(job.payload?.provider) ?? null,
      providerId,
      type: contentType,
      status: job.status as QueueItemContract["status"],
      // One command spans download → import; the phase comes from the persisted
      // lifecycle state, not a separate ImportDownload row.
      stage: (job.name === CommandNames.ImportDownload
        || downloadState.state === "importPending"
        || downloadState.state === "importing"
        || downloadState.state === "importFailed")
        ? "import"
        : "download",
      progress: (typeof downloadState.progress === "number" && Number.isFinite(downloadState.progress))
        ? downloadState.progress
        : (typeof job.progress === "number" && Number.isFinite(job.progress) ? job.progress : 0),
      error: getOptionalString(job.error) ?? null,
      failure: presentFailure(job.error, {
        provider: getOptionalString(downloadState.fallbackProvider) ?? getOptionalString(job.payload?.provider),
      }),
      created_at: job.created_at || new Date().toISOString(),
      updated_at: job.updated_at || job.created_at || new Date().toISOString(),
      started_at: job.started_at ?? null,
      completed_at: job.completed_at ?? null,
      url: getOptionalString(job.payload?.url) ?? null,
      path: getOptionalString(job.payload?.path) ?? null,
      title: title || "Unknown",
      artist: artist || "Unknown",
      cover: renderableProviderArtworkUrl(cover, getOptionalString(job.payload?.provider)),
      quality: quality ?? null,
      album_id: albumId ?? null,
      album_title: albumTitle ?? null,
      media_id: mediaId,
      currentFileNum: typeof downloadState.currentFileNum === "number" ? downloadState.currentFileNum : undefined,
      totalFiles: typeof downloadState.totalFiles === "number" ? downloadState.totalFiles : undefined,
      currentTrack: getOptionalString(downloadState.currentTrack) ?? undefined,
      currentProviderTrackId: getOptionalString(downloadState.currentProviderTrackId) ?? undefined,
      currentTrackNum: typeof downloadState.currentTrackNum === "number"
        ? downloadState.currentTrackNum
        : getOptionalNumber(job.payload?.trackNumber) ?? undefined,
      currentVolumeNum: typeof downloadState.currentVolumeNum === "number"
        ? downloadState.currentVolumeNum
        : getOptionalNumber(job.payload?.volumeNumber) ?? undefined,
      trackProgress: typeof downloadState.trackProgress === "number" ? downloadState.trackProgress : undefined,
      trackStatus: getOptionalString(downloadState.trackStatus) as QueueItemContract["trackStatus"] | undefined,
      statusMessage: (job.status === "queued" && provider ? metadataBatch.authHoldMessages.get(normalizeProviderId(provider)) : undefined)
        ?? getOptionalString(downloadState.statusMessage)
        ?? acquisitionWaitMessage(job.payload?.acquisitionWaitReason),
      state: getOptionalString(downloadState.state) as QueueItemContract["state"] | undefined,
      outcome: (() => {
        const outcome = getOptionalString(downloadState.outcome);
        return outcome === "ok" || outcome === "completedWithWarning"
          ? outcome
          : undefined;
      })(),
      warningMessage: getOptionalString(downloadState.warningMessage) ?? null,
      speed: getOptionalString(downloadState.speed) ?? undefined,
      eta: getOptionalString(downloadState.eta) ?? undefined,
      size: typeof downloadState.size === "number" ? downloadState.size : undefined,
      sizeleft: typeof downloadState.sizeleft === "number" ? downloadState.sizeleft : undefined,
      tracks,
      queuePosition,
      slot,
      ref_key: job.ref_id ?? null,
      plan_id: job.plan_id ?? null,
      edition_id: job.edition_id ?? null,
    };
  }
}
