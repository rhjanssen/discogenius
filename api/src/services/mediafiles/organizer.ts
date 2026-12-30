import { isSpatialAudioQuality } from '../../utils/spatial-audio.js';
import {
  captureLinkedExtras,
  emptyExtraDeletionResult,
  type ExtraDeletionResult,
  type LinkedExtraSnapshot,
} from "../extras/files/extra-file-deletion.js";
import { ExtraFileService } from "../extras/files/extra-file-service.js";
import { validateExecutionManifest } from '../download/execution-manifest.js';
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { db, withSqliteWriteGate } from "../../database.js";
import { withAlbumFolder, withAlbumFolders, withHddIoPermit, type DiskAdmissionMeta } from "../commands/disk-admission.js";
import { Config } from "../config/config.js";
import { downloadAlbumVideoCover, downloadVideoThumbnail, saveAlbumNfoFile, saveArtistNfoFile, saveVideoNfoFile } from "./metadata-files.js";
import { streamingProviderManager } from "../providers/index.js";
import { getNamingConfig, joinCappedFileName, renderFileStem, renderRelativePath } from "../config/naming.js";
import { resolveArtistFolderForIdentityUpdate, resolveArtistFolderForImport, resolveArtistFolderForPersistence, shouldReapplyArtistPathTemplate } from "../music/artist-paths.js";
import { parseAudioFile, deriveQuality, deriveVideoQuality, convertToMp4, embedVideoThumbnail } from "./audioUtils.js";
import { copyFileAtomicVerified } from "./media-file-rewrite.js";
import { describeOtherLength } from "./audio-damage.js";
import { observedFactsFromFile } from "../providers/audio-facts.js";
import { rejectDeliveredOffer } from "../download/offer-availability.js";
import { computeFileSha256, LibraryFilesService, readLibraryFileStat, removeEmptyParents, resolveVideoTypeSuffix, type LibraryFileStat } from "./library-files.js";
import { type DeletionScope } from "./library-deletion-scope.js";
import { AudioTagService, type StagedAudioTagResult } from "./audio-tag-service.js";
import { measureReplayGain, replayGainBackfillEnabled } from "./replaygain-backfill.js";
import { resolveLibraryRootPath, resolveStoredLibraryPath } from "./library-paths.js";
import { isCaseInsensitivePath, normalizeResolvedPath, renameToCanonicalCase, sameDirectoryEntry } from "./path-utils.js";
import { getDefaultStreamingSource, getDownloadWorkspacePath, validateDownloadWorkspacePath } from "../download/download-routing.js";
import { HISTORY_EVENT_TYPES, recordHistoryEvent } from "../commands/history-events.js";
import { MoveArtistService } from "./move-artist-service.js";
import {
  loadArtistMetadataIdentity,
  resolveArtistMetadataId,
  resolveArtistMbid,
  stampArtistLibraryPath,
} from "../music/managed-artists.js";
import { renderAudioRelativePathForLibrary } from "./audio-library-path.js";
import { resolveLibraryFileIdentity } from "./library-file-identity.js";
import {
  findBetterReleaseTrackFile,
  forgetRetiredLibraryFileRows,
  listPreviousReleaseTrackFiles,
  listPreviousVideoFiles,
  resolveReleaseTrackId,
  unlinkRetiredLibraryFiles,
  type ReleaseTrackReplacement,
  type RetiredLibraryFile,
} from "./release-track-replacement.js";
import { getCanonicalTrackPosition, resolveCanonicalTrackPosition } from "../metadata/canonical-track-position.js";
import { getCanonicalAlbumMetadata, getCanonicalMediumNaming } from "../metadata/canonical-album-metadata.js";
import {
  albumCoverLocalUrl,
  albumMbidForEdition,
  discardEditionCoverIfDuplicateOfAlbum,
  releaseGroupHasMultipleMonitoredEditions,
  resolveAlbumArtwork,
  resolveEditionArtwork,
} from "../metadata/media-cover-service.js";
import { materializeMediaCoverToFile } from "../metadata/media-cover-materialization.js";
import { saveArtistPictures } from "./artist-pictures.js";
import { compareVideoOffersByQualityThenProvider } from "../music/video-offer-resolver.js";
import { ProviderCatalogRepository } from "../providers/provider-catalog-repository.js";
import {
  PROVIDER_ITEM_AGREED_RELEASE_GROUP_MBID_SQL,
  PROVIDER_RESOLVED_ALBUM_ID_SQL,
  providerItemOnAnyReleaseSql,
} from "../providers/provider-item-artist-scope.js";
import {
  findAdjacentLyricSidecar,
  LYRIC_SIDECAR_EXTENSIONS,
  readLyricSidecar,
  SYNCHRONIZED_LYRIC_EXTENSION,
  type LyricSidecarExtension,
} from "../extras/lyrics/lyric-sidecar.js";
import {
  loadProviderTrackIdSet,
  matchAlbumFilesByProviderId,
  matchAppleMusicBundledVideoFiles,
  resolveMatchedCanonicalAlbumTrackRow,
  type MatchedAlbumTrackRow,
} from "./album-organize.js";
import {
  lookupCatalogVideoAfterUpsert,
  resolveCanonicalVideoArtistId,
  resolveOrganizeVideoTitle,
} from "./video-organize.js";
import { recycleLibraryFile, removeLibraryFile } from "./recycle-bin.js";
import { libraryFoldersChanged, libraryVideoArtistChanged } from "../media-servers/library-changes.js";
import { parseJsonStringList } from "../../utils/json.js";

export {
  loadBundledVideoTrackCandidates,
  lookupCatalogVideoAfterUpsert,
  normalizeBundledVideoTitle,
  resolveCanonicalVideoArtistId,
  resolveOrganizeVideoTitle,
} from "./video-organize.js";

// ArtistMetadata.genres / Albums.genres store a JSON array of strings.
// Naming tokens use the primary (first) genre, matching the
// `Genres?.FirstOrDefault()` convention.
export function firstGenre(genresJson: string | null | undefined): string | null {
  return parseJsonStringList(genresJson)[0] ?? null;
}

export function getAlbumVideoCoverName(albumCoverName: string): string {
  const parsedName = path.parse(albumCoverName);
  return `${parsedName.name}.mp4`;
}

export function providerSupportsAlbumVideoCovers(providerId: string | null | undefined): boolean {
  const normalized = String(providerId || "").trim();
  if (!normalized) return false;
  try {
    return streamingProviderManager.getStreamingProvider(normalized).capabilities?.albumVideoCovers === true;
  } catch {
    return false;
  }
}

/**
 * Prefer the canonical Albums.video_cover id/URL. When missing (common after a
 * list-only artist scan that omitted motion art), ask the provider plugin and
 * home the result onto Albums so later imports/backfills reuse it.
 */
export async function resolveAlbumVideoCoverForLibrary(options: {
  storedVideoCover?: string | null;
  provider?: string | null;
  providerAlbumId?: string | null;
  releaseGroupMbid?: string | null;
}): Promise<string | null> {
  const stored = String(options.storedVideoCover || "").trim();
  if (stored) {
    return stored;
  }

  const providerId = String(options.provider || "").trim();
  const providerAlbumId = String(options.providerAlbumId || "").trim();
  if (!providerId || !providerAlbumId) {
    return null;
  }

  try {
    const provider = streamingProviderManager.getStreamingProvider(providerId);
    if (provider.capabilities?.albumVideoCovers !== true || typeof provider.getAlbum !== "function") {
      return null;
    }
    const album = await provider.getAlbum(providerAlbumId);
    const videoCover = String(album?.videoCover || "").trim() || null;
    const releaseGroupMbid = String(options.releaseGroupMbid || "").trim();
    if (videoCover && releaseGroupMbid) {
      await withSqliteWriteGate(() => db.prepare(`
        UPDATE Albums
        SET video_cover = COALESCE(NULLIF(?, ''), video_cover),
            updated_at = CURRENT_TIMESTAMP
        WHERE mbid = ?
      `).run(videoCover, releaseGroupMbid), "import:sidecar-facts");
    }
    return videoCover;
  } catch (error) {
    console.warn(
      `[Organizer] Failed to resolve animated cover from ${providerId} album ${providerAlbumId}:`,
      error,
    );
    return null;
  }
}

export function getReleaseYear(releaseDate: string | null | undefined): string | null {
  if (!releaseDate) return null;
  const match = releaseDate.match(/^(\d{4})/);
  return match ? match[1] : null;
}

export function commonPathPrefix(paths: string[]): string {
  if (paths.length === 0) return "";

  const split = (p: string) =>
    p
      .split(/[\\/]+/g)
      .filter(Boolean)
      .filter((seg) => seg !== "." && seg !== "..");

  let prefix = split(paths[0]);
  for (const p of paths.slice(1)) {
    const segs = split(p);
    while (prefix.length > 0 && !prefix.every((seg, i) => segs[i] === seg)) {
      prefix = prefix.slice(0, -1);
    }
    if (prefix.length === 0) break;
  }

  return prefix.length > 0 ? path.join(...prefix) : "";
}

export function deriveAlbumDirRelativeFromTrackPath(trackTemplate: string, relativeTrackPath: string): string {
  const renderedSegments = relativeTrackPath.split(/[\\/]+/g).filter(Boolean);
  const dirSegments = renderedSegments.slice(0, -1);
  if (dirSegments.length === 0) return "";

  const templateSegments = (trackTemplate || "").split(/[\\/]+/g).filter(Boolean);
  const templateDirSegments = templateSegments.slice(0, -1);

  const volumeDirIndex = templateDirSegments.findIndex((seg) => /\{[^}]*?(?:volumeNumber|medium)/i.test(seg));
  if (volumeDirIndex >= 0) {
    return volumeDirIndex > 0 ? path.join(...dirSegments.slice(0, volumeDirIndex)) : "";
  }

  return path.join(...dirSegments);
}

type OrganizeType = "album" | "track" | "video";

type OrganizeRequest = {
  type: OrganizeType | string;
  libraryId?: number | null;
  providerId?: string;
  provider?: string | null;
  releaseGroupMbid?: string | null;
  releaseMbid?: string | null;
  canonicalTrackMbid?: string | null;
  canonicalRecordingMbid?: string | null;
  albumId?: string | null;
  albumTitle?: string | null;
  slot?: string | null;
  trackNumber?: number | null;
  volumeNumber?: number | null;
  /** Hybrid / partial album jobs: map provider track ids → catalog identity. */
  trackOffers?: Array<{
    provider?: string;
    providerTrackId: string;
    providerAlbumId?: string | null;
    canonicalTrackMbid?: string | null;
    canonicalRecordingMbid?: string | null;
    title?: string;
    quality?: string | null;
    trackNum?: number | null;
    volumeNum?: number | null;
  }>;
  downloadPath?: string;
  /** Provider track keys whose staged file was repacked to level-8 FLAC in staging. */
  repackedFlacTrackKeys?: ReadonlySet<string>;
  onProgress?: (progress: {
    phase: "importing" | "finalizing";
    currentFileNum?: number;
    totalFiles?: number;
    currentTrack?: string;
    currentTrackNum?: number | null;
    currentVolumeNum?: number | null;
    currentProviderTrackId?: string | null;
    trackStatus?: "downloading" | "completed" | "error" | "skipped";
    statusMessage?: string;
  }) => void;
};

/** Where an imported album's animated cover belongs, captured while the organizer knows the folder. */
export type AlbumVideoCoverRequest = {
  artistId: string;
  libraryId: number | null;
  albumId: string;
  albumDir: string;
  libraryRoot: string;
  storedVideoCover: string | null;
  provider: string;
  providerAlbumId: string;
  releaseGroupMbid: string | null;
  releaseMbid: string | null;
};

export type OrganizeResult = {
  type: OrganizeType;
  providerId: string;
  processedTrackIds: string[];   // Track IDs that were successfully organized
  totalTracksInStaging: number;  // How many media files were found in the download workspace
  expectedTracks?: number;       // How many tracks the album should have (for albums)
  /**
   * Exact operation identity: provider track id -> the TrackFiles row this
   * organize actually created or updated for it.
   *
   * Callers that need to attach per-file facts (imported quality, library
   * assignment) MUST use this rather than re-finding rows by provider_id — a
   * provider id is unique only within (provider, entity_type), so a bulk update
   * keyed on it can hit another provider's file, and position-zipping two lists
   * can assign one track's quality to another's row.
   */
  importedTrackFileIds: Record<string, number>;
  /** Animated cover still to fetch. Network work; the import leaves it to EnrichImportedFiles. */
  albumVideoCover?: AlbumVideoCoverRequest;
  /** Offered tracks this organize did not place, with the failure cause. */
  trackGaps?: Array<{
    position: string | null;
    title: string | null;
    providerId: string;
    cause: string;
  }>;
};

type OrganizerArtistContext = {
  artistId: string;
  artistName: string;
  artistMbId: string;
  artistPath: string;
  artistGenre: string | null;
};

type CanonicalAlbumImportContext = {
  provider: string;
  providerAlbumId: string;
  releaseGroupMbid: string | null;
  releaseMbid: string | null;
  slot: "stereo" | "spatial";
  quality: string | null;
  title: string | null;
  artistMbid: string | null;
  artistName: string | null;
  cover: string | null;
  videoCover: string | null;
  volumeCount: number | null;
  releaseDate: string | null;
  albumType: string | null;
};

/** Tracks on any of these releases of one service. */
export function countReleaseTracks(provider: string, releaseIds: readonly string[]): number {
  return db.prepare(`
    SELECT COUNT(DISTINCT track.id)
    FROM ProviderItems release
    JOIN ProviderEditionMembers member ON member.provider_edition_item_id = release.id
    JOIN ProviderItems track ON track.id = member.member_item_id AND track.entity_type = 'track'
    WHERE release.provider = ? AND release.entity_type = 'release'
      AND release.provider_id IN (${releaseIds.map(() => "?").join(", ")})
  `).pluck().get(provider, ...releaseIds) as number;
}

interface VideoOccupant {
  id: number;
  artist_id: number | string;
  provider: string | null;
  provider_id: string | null;
  quality: string | null;
  file_path: string;
  library_root: string | null;
}

export class OrganizerService {

  private static readonly AUDIO_EXTENSIONS = new Set([
    ".flac",
    ".m4a",
    ".mp3",
    ".aac",
    ".wav",
    ".ogg",
    ".opus",
    ".aif",
    ".aiff",
  ]);

  private static readonly VIDEO_EXTENSIONS = new Set([
    ".mp4",
    ".mkv",
    ".mov",
    ".m4v",
    ".webm",
    ".ts",
  ]);

  private static async fetchProviderArtist(artistId: string, providerId?: string | null): Promise<any> {
    const provider = providerId
      ? streamingProviderManager.getStreamingProvider(providerId)
      : streamingProviderManager.getDefaultStreamingProvider();
    const artist = await provider.getArtist(artistId);
    return artist?.raw || artist;
  }

  private static async fetchProviderTrack(trackId: string, providerId?: string | null): Promise<any> {
    const provider = providerId
      ? streamingProviderManager.getStreamingProvider(providerId)
      : streamingProviderManager.getDefaultStreamingProvider();
    const track = await provider.getTrack(trackId);
    return track?.raw || track;
  }

  private static async fetchProviderVideo(videoId: string, providerId?: string | null): Promise<any> {
    const provider = providerId
      ? streamingProviderManager.getStreamingProvider(providerId)
      : streamingProviderManager.getDefaultStreamingProvider();
    if (!provider.getVideo) {
      throw new Error(`${provider.name} does not support video metadata`);
    }
    const video = await provider.getVideo(videoId);
    if (!video) {
      return null;
    }
    // Prefer the mapped ProviderVideo fields (title/artist/quality). Returning
    // `.raw` alone drops YouTube titles that live under videoDetails and stamps
    // "Unknown Video" into Recordings / filenames.
    const raw = (video.raw && typeof video.raw === "object") ? video.raw as Record<string, unknown> : {};
    return {
      ...raw,
      ...video,
      title: video.title || (raw as { title?: string }).title || null,
      provider_id: video.providerId || videoId,
      artist_id: video.artist?.providerId || null,
      quality: video.quality || null,
      explicit: video.explicit ? 1 : 0,
    };
  }

  private static refreshArtistPathFromTemplateIfNeeded(artistId: string) {
    const artist = loadArtistMetadataIdentity(artistId);
    if (!artist) {
      return;
    }

    if (!shouldReapplyArtistPathTemplate({
      artistId: artist.id,
      artistName: String(artist.name || "Unknown Artist"),
      artistMbId: artist.mbid || null,
      existingPath: artist.path || null,
    })) {
      return;
    }

    try {
      MoveArtistService.moveArtist({
        artistId: String(artist.id),
        applyNamingTemplate: true,
        moveFiles: true,
      });
    } catch (error) {
      console.warn(`[Organizer] Failed to reapply artist path template for ${artistId}:`, error);
    }
  }

  private static resolveCanonicalArtistForAlbum(
    album: any,
    preferredReleaseGroupMbid?: string | null,
  ): OrganizerArtistContext {
    const fallbackArtistId = String(album?.artist_id || "").trim();
    // A provider edition can be accepted against several canonical groups
    // (edition supersets). The download job names one; use that instead of
    // requiring every accepted match to agree, which left artist_id empty
    // and TrackFiles INSERT failing FOREIGN KEY.
    const releaseGroupMbid = String(preferredReleaseGroupMbid || album?.mb_release_group_id || "").trim();

    const artistFolderSelect = `
      a.id,
      a.name,
      a.mbid,
      (
        SELECT membership.path
        FROM LibraryArtists membership
        JOIN Libraries library
          ON library.id = membership.library_id
         AND library.enabled = 1
        WHERE membership.artist_metadata_id = a.id
        ORDER BY library.id
        LIMIT 1
      ) AS path,
      a.disambiguation,
      a.genres
    `;

    let artist = releaseGroupMbid
      ? db.prepare(`
          SELECT ${artistFolderSelect}
          FROM Albums rg
          JOIN ArtistMetadata a ON a.mbid = rg.artist_mbid
          WHERE rg.mbid = ?
        `).get(releaseGroupMbid) as any
      : null;

    if (!artist && fallbackArtistId) {
      artist = db.prepare(`
        SELECT ${artistFolderSelect}
        FROM ArtistMetadata a
        WHERE a.id = ? OR a.mbid = ?
        LIMIT 1
      `).get(fallbackArtistId, fallbackArtistId) as any;
    }

    if (!artist?.name) {
      const fallbackArtist = fallbackArtistId
        ? db.prepare("SELECT id FROM ArtistMetadata WHERE id = ?").get(fallbackArtistId) as { id?: string } | undefined
        : null;
      if (fallbackArtist?.id) {
        return {
          artistId: String(fallbackArtist.id),
          artistName: "Unknown Artist",
          artistMbId: "",
          artistPath: "Unknown Artist",
          artistGenre: null,
        };
      }
      throw new Error(
        `Cannot import: no managed artist for release group ${releaseGroupMbid || "unknown"}`,
      );
    }

    const artistId = String(artist.id);
    const artistMbId = artist.mbid ? String(artist.mbid) : "";
    let artistPath = String(artist.path || "").trim();
    if (artistMbId) {
      const resolved = resolveArtistFolderForIdentityUpdate({
        artistId,
        artistName: artist.name,
        artistMbId,
        artistDisambiguation: artist.disambiguation || null,
        existingPath: artistPath || null,
      });
      artistPath = resolved.path;
      if (resolved.shouldReplaceExistingPath) {
        stampArtistLibraryPath(Number(artist.id), artistPath, true);
      }
    } else if (!artistPath) {
      artistPath = resolveArtistFolderForPersistence({
        artistId,
        artistName: artist.name,
      });
      stampArtistLibraryPath(Number(artist.id), artistPath, false);
    }

    return {
      artistId: artistMbId || String(artist.id),
      artistName: String(artist.name || "Unknown Artist"),
      artistMbId,
      artistPath,
      artistGenre: firstGenre(artist.genres),
    };
  }

  private static resolveCanonicalAlbumImportContext(raw: OrganizeRequest, providerAlbumId: string): CanonicalAlbumImportContext | null {
    const provider = String(raw.provider || getDefaultStreamingSource()).trim() || getDefaultStreamingSource();
    // Job acquisition-plan identity is exact. Provider IDs are never parsed as
    // composites or position-mapped to a canonical release.
    const releaseGroupMbid = String(raw.releaseGroupMbid || raw.albumId || "").trim();
    const releaseMbid = String(raw.releaseMbid || "").trim();
    const requestedSlot = String(raw.slot || "").trim().toLowerCase();
    const row = db.prepare(`
      SELECT
        pi.provider AS provider,
        pi.provider_id AS providerAlbumId,
        rg.mbid AS releaseGroupMbid,
        selected_release.mbid AS releaseMbid,
        COALESCE(
          NULLIF(?, ''),
          CASE WHEN EXISTS (
            SELECT 1
            FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
            WHERE allowed.value = 'spatial'
          ) THEN 'spatial' ELSE 'stereo' END
        ) AS slot,
        COALESCE(
          (
            SELECT COALESCE(
              NULLIF(variant.provider_quality_label, ''),
              variant.quality_class
            )
            FROM AcquisitionPlanTracks plan_track
            JOIN ProviderItemAudioVariants variant
              ON variant.id = plan_track.provider_audio_variant_id
            WHERE plan_track.plan_id = plan.id
            ORDER BY plan_track.id
            LIMIT 1
          ),
          NULL
        ) AS quality,
        rg.title,
        rg.artist_mbid AS artistMbid,
        am.name AS artistName,
        COALESCE(pi.cover_id, pi.artwork_url) AS providerCover,
        rg.video_cover AS videoCover,
        selected_release.date AS releaseDate,
        rg.primary_type AS albumType,
        COALESCE(
          NULLIF(selected_release.media_count, 0),
          (
            SELECT COUNT(DISTINCT CAST(COALESCE(
              json_extract(media.value, '$.Position'),
              json_extract(media.value, '$.position'),
              0
            ) AS INTEGER))
            FROM json_each(selected_release.media) media
            WHERE CAST(COALESCE(
              json_extract(media.value, '$.Position'),
              json_extract(media.value, '$.position'),
              0
            ) AS INTEGER) > 0
          ),
          1
        ) AS volumeCount
      FROM ProviderItems pi
      JOIN ProviderEditionMatches release_match
        ON release_match.provider_edition_item_id = pi.id
       AND release_match.match_state = 'accepted'
      JOIN AlbumEditions selected_release
        ON selected_release.id = release_match.edition_id
      JOIN Albums rg
        ON rg.id = selected_release.release_group_id
      LEFT JOIN ArtistMetadata am ON am.mbid = rg.artist_mbid
      LEFT JOIN AcquisitionPlanSources plan_source
        ON plan_source.provider_edition_match_id = release_match.id
      LEFT JOIN AcquisitionPlans plan
        ON plan.id = plan_source.plan_id
       AND plan.state = 'current'
      LEFT JOIN LibraryEditions planned
        ON planned.library_id = plan.library_id
       AND planned.edition_id = plan.edition_id
       AND planned.preferred_plan_key = plan.plan_key
      LEFT JOIN LibraryEditions library_release
        ON library_release.id = planned.id
       AND library_release.edition_id = selected_release.id
      LEFT JOIN Libraries library
        ON library.id = library_release.library_id
      LEFT JOIN quality_profiles quality_profile
        ON quality_profile.id = library.quality_profile_id
      WHERE pi.provider = ?
        AND pi.entity_type = 'release'
        AND pi.provider_id = ?
        AND (? = '' OR rg.mbid = ?)
        AND (? = '' OR selected_release.mbid = ?)
      ORDER BY
        CASE WHEN planned.id IS NOT NULL THEN 0 ELSE 1 END,
        CASE WHEN (
          CASE WHEN EXISTS (
            SELECT 1
            FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
            WHERE allowed.value = 'spatial'
          ) THEN 'spatial' ELSE 'stereo' END
        ) = ? THEN 0 ELSE 1 END,
        release_match.confidence DESC,
        pi.updated_at DESC
      LIMIT 1
    `).get(
      requestedSlot || "stereo",
      provider,
      providerAlbumId,
      releaseGroupMbid,
      releaseGroupMbid,
      releaseMbid,
      releaseMbid,
      requestedSlot || "stereo",
    ) as any;

    if (!row?.releaseGroupMbid && !row?.releaseMbid) {
      return null;
    }

    // Canonical artwork (Servarr Metadata Server/Cover Art Archive) is stored on Albums.images;
    // the provider cover from the selected offer snapshot is the fallback.
    const canonicalCover = row.releaseGroupMbid
      ? albumCoverLocalUrl({ albumMbid: row.releaseGroupMbid })
      : null;

    const slot = String(row.slot || requestedSlot || "stereo").toLowerCase() === "spatial" ? "spatial" : "stereo";
    return {
      provider: String(row.provider || provider),
      providerAlbumId,
      releaseGroupMbid: row.releaseGroupMbid || null,
      releaseMbid: row.releaseMbid || null,
      slot,
      quality: row.quality || null,
      title: row.title || null,
      artistMbid: row.artistMbid || null,
      artistName: row.artistName || null,
      cover: canonicalCover || row.providerCover || null,
      videoCover: row.videoCover || null,
      volumeCount: row.volumeCount == null ? null : Number(row.volumeCount),
      releaseDate: row.releaseDate || null,
      albumType: row.albumType || null,
    };
  }

  /**
   * Match downloaded files to provider tracks. Provider-id basenames remain
   * the authoritative fast path. The pinned Apple downloader hard-codes
   * album-bundled video names as `NN. Title.mp4`, so those files get a narrow,
   * provider-aware exact-title/position fallback against materialized VIDEO
   * offers. Ambiguous names remain staged for manual recovery.
   * Refresh orchestration stays here; matching lives in album-organize-helpers.
   */
  private static async matchAlbumFilesToTracks(
    albumId: string,
    files: string[],
    context?: CanonicalAlbumImportContext | null,
    trackOffers?: OrganizeRequest["trackOffers"],
  ): Promise<Map<string, string>> {
    const albumIds = Array.from(new Set([
      ...albumId.split(";").map((part) => part.trim()).filter(Boolean),
      ...(trackOffers || [])
        .map((offer) => String(offer.providerAlbumId || "").trim())
        .filter(Boolean),
    ]));
    if (albumIds.length === 0) {
      return new Map();
    }

    const provider = String(context?.provider || "").trim();
    const unionOfferIds = (ids: Set<string>) => {
      for (const offer of trackOffers || []) {
        const tipId = String(offer.providerTrackId || "").trim();
        if (tipId) ids.add(tipId);
      }
      return ids;
    };
    let providerTrackIds = unionOfferIds(this.loadProviderTrackIdSet(albumIds, provider));
    const refreshProviderTrackIds = async () => {
      const { RefreshAlbumService } = await import("../music/refresh-album-service.js");
      for (const id of albumIds) {
        try {
          await RefreshAlbumService.refreshTracks(id, { provider: provider || undefined });
        } catch (error) {
          console.warn(`[Organizer] Failed to materialize provider track offers for album ${id}:`, error);
        }
      }
      providerTrackIds = unionOfferIds(this.loadProviderTrackIdSet(albumIds, provider));
    };

    if (providerTrackIds.size === 0) {
      await refreshProviderTrackIds();
    }

    let result = matchAlbumFilesByProviderId(files, providerTrackIds);
    if (result.missingProviderIds.size > 0) {
      await refreshProviderTrackIds();
      result = matchAlbumFilesByProviderId(files, providerTrackIds);
    }

    matchAppleMusicBundledVideoFiles({
      files,
      matched: result.matched,
      provider,
      albumIds,
      videoExtensions: this.VIDEO_EXTENSIONS,
    });
    return result.matched;
  }

  /**
   * Import one album-bundled music video (providers like Apple Music append
   * videos to deluxe/festival tracklists). Identity comes from the
   * materialized provider track row (library_slot='video'), whose canonical
   * link points at the release's video Recording — so the file lands in the
   * video library (or inline, per layout) while keeping album/track identity,
   * and the recording gains a provider VIDEO offer like any standalone video.
   */
  private static async importAlbumBundledVideoFile(params: {
    src: string;
    provider: string;
    providerTrackId: string;
    artistId: string;
    artistName: string;
    artistMbId: string | null;
    artistFolder: string;
    artistGenres?: string | null;
    releaseGroupMbid: string | null;
    videoRoot: string;
  }): Promise<boolean> {
    if (!Config.getFilteringConfig().include_videos) {
      console.log(`[Organizer] Skipping bundled video ${params.src} because music video monitoring (include_videos) is disabled in settings.`);
      try { fs.rmSync(params.src, { force: true }); } catch { /* staging cleanup is best-effort */ }
      return false;
    }
    // Read the bundled video's identity from the typed authority the download
    // already resolved: the provider VIDEO item, its accepted ProviderVideoMatches
    // edge, and the canonical release context of the release it occurs on. The
    // organizer consumes those decisions — it never re-matches.
    const row = db.prepare(`
      SELECT
        recording.title AS title,
        recording.video_variant AS video_variant,
        pi.duration_ms / 1000.0 AS duration,
        pi.explicit,
        pi.video_quality AS quality,
        recording.mbid AS recording_mbid,
        video_match.recording_id AS recording_id,
        recording.artist_mbid AS artist_mbid,
        -- Fallback only: the caller prefers the download's explicit release
        -- group (params.releaseGroupMbid). This yields a group solely when every
        -- accepted release match for this item agrees, else NULL.
        ${PROVIDER_ITEM_AGREED_RELEASE_GROUP_MBID_SQL} AS release_group_mbid
      FROM ProviderItems pi
      LEFT JOIN ProviderVideoMatches video_match
        ON video_match.provider_video_item_id = pi.id
       AND video_match.match_state = 'accepted'
      LEFT JOIN Recordings recording ON recording.id = video_match.recording_id
      WHERE pi.provider = ? AND pi.entity_type = 'video'
        AND pi.provider_id = CAST(? AS TEXT)
      LIMIT 1
    `).get(params.provider, params.providerTrackId) as {
      title?: string | null;
      video_variant?: string | null;
      duration?: number | null;
      explicit?: number | null;
      quality?: string | null;
      recording_mbid?: string | null;
      recording_id?: number | null;
      artist_mbid?: string | null;
      release_group_mbid?: string | null;
    } | undefined;
    // Fail closed: without an accepted ProviderVideoMatches edge this bundled
    // video has no canonical identity, and the organizer does not invent one.
    if (!row || row.recording_id == null) {
      if (row) {
        console.warn(
          `[Organizer] Skipping bundled video ${params.provider}:${params.providerTrackId} — no accepted provider video match`,
        );
      }
      return false;
    }

    const title = String(row.title || "Unknown Video");
    const naming = getNamingConfig();
    const videoNamingTemplate = path.join(params.artistFolder, naming.video_file);
    const sourceMetrics = await parseAudioFile(params.src);
    const sourceVideoQuality = deriveVideoQuality(sourceMetrics) ?? row.quality ?? null;
    const destName = joinCappedFileName(renderFileStem(naming.video_file, {
      provider: params.provider,
      artistName: params.artistName,
      artistId: params.artistId,
      artistMbId: params.artistMbId || "",
      artistGenre: firstGenre(params.artistGenres),
      trackId: params.providerTrackId,
      videoId: params.providerTrackId,
      videoTitle: title,
      videoType: resolveVideoTypeSuffix(title, row.video_variant),
      explicit: Number(row.explicit || 0) === 1,
      quality: sourceVideoQuality,
      codec: sourceMetrics.codec || null,
      bitrate: sourceMetrics.bitrate || null,
      sampleRate: sourceMetrics.sampleRate || null,
      bitDepth: sourceMetrics.bitDepth || null,
      channels: sourceMetrics.channels || null,
    }), ".mp4");
    const separatedDest = path.join(params.videoRoot, params.artistFolder, destName);
    const artistMetadataId = resolveArtistMetadataId(params.artistId);
    if (artistMetadataId == null) {
      throw new Error(`[Organizer] Cannot resolve ArtistMetadata identity for ${params.artistId}`);
    }
    const inlineExpected = LibraryFilesService.computeExpectedPath({
      id: -1,
      artist_metadata_id: artistMetadataId,
      album_id: params.releaseGroupMbid || row.release_group_mbid || null,
      media_id: params.providerTrackId,
      file_path: separatedDest,
      relative_path: path.relative(params.videoRoot, separatedDest),
      library_root: params.videoRoot,
      file_type: "video",
      extension: "mp4",
      quality: sourceVideoQuality,
      provider: params.provider,
      provider_entity_type: "video",
      provider_id: params.providerTrackId,
    });
    const dest = inlineExpected.expectedPath || separatedDest;
    const organizedVideoRoot = this.resolveLibraryRoot(dest) || params.videoRoot;
    const occupant = this.videoDestinationOccupant({
      destPath: dest,
      incomingProvider: params.provider,
      incomingProviderId: params.providerTrackId,
      incomingQuality: sourceVideoQuality,
    });
    if (occupant === "skip") {
      try { fs.rmSync(params.src, { force: true }); } catch { /* staging cleanup is best-effort */ }
      return false;
    }
    this.ensureDir(path.dirname(dest));

    let derivedVideoQuality = sourceVideoQuality;
    let albumIdForFile = params.releaseGroupMbid || row.release_group_mbid || null;
    let libraryFileId: number | null = null;
    await this.holdImportFolders([params.src, dest], async () => {
    await this.placeVideo(params.src, dest);
    if (occupant) await withSqliteWriteGate(() => this.retireReplacedVideo(occupant, dest), "import:replaced-video");

    const metrics = await withHddIoPermit(this.importDiskMeta(), () => parseAudioFile(dest));
    derivedVideoQuality = deriveVideoQuality(metrics) ?? row.quality ?? null;
    albumIdForFile = params.releaseGroupMbid || row.release_group_mbid || null;

    const mediaWriteParams = {
      artistId: params.artistId,
      albumId: albumIdForFile,
      mediaId: params.providerTrackId,
      filePath: dest,
      libraryRoot: organizedVideoRoot,
      fileType: "video" as const,
      sourceProvider: params.provider,
      quality: derivedVideoQuality,
      namingTemplate: videoNamingTemplate,
      expectedPath: dest,
      bitDepth: metrics.bitDepth,
      sampleRate: metrics.sampleRate,
      bitrate: metrics.bitrate,
      codec: metrics.codec,
      videoCodec: metrics.videoCodec,
      channels: metrics.channels,
      width: metrics.width,
      height: metrics.height,
    };
    const prepared = await this.prepareMediaFileWrite(mediaWriteParams);
    await withSqliteWriteGate(() => db.transaction(() => {
      // Refresh ONLY the provider VIDEO offer's own facts (never canonical ids,
      // never INSERT OR REPLACE). Match authority belongs to the matcher: the
      // organizer reads the accepted ProviderVideoMatches edge above and fails
      // closed without one, but never writes, re-affirms or re-scores it.
      const upsertedProviderItemId = new ProviderCatalogRepository(db).upsertItem({
        provider: params.provider,
        entityType: "video",
        providerId: params.providerTrackId,
        title,
        durationMs: row.duration == null ? null : Math.round(Number(row.duration) * 1000),
        availability: "available",
        checkedAt: new Date().toISOString(),
        videoQuality: derivedVideoQuality,
      });

      const resolvedForCommit = prepared.preResolved.canonicalIdentity.providerEntityType === "video"
        && prepared.preResolved.canonicalIdentity.providerId === params.providerTrackId
        ? { ...prepared.preResolved, sourceProviderItemId: upsertedProviderItemId, sourceProviderItemIdResolved: true }
        : prepared.preResolved;

      libraryFileId = this.persistLibraryFile({
        ...mediaWriteParams,
        ...prepared,
        preResolved: resolvedForCommit,
      });

      try {
        recordHistoryEvent({
          artistId: params.artistId,
          albumId: albumIdForFile,
          mediaId: params.providerTrackId,
          libraryFileId,
          eventType: HISTORY_EVENT_TYPES.TrackFileImported,
          quality: derivedVideoQuality,
          sourceTitle: title,
          data: { importedPath: dest, bundledWithAlbum: true },
        });
      } catch (historyError) {
        console.warn(`[Organizer] Failed to record bundled-video import history for ${params.providerTrackId}:`, historyError);
      }
    })(), "import:media-commit");
    });

    libraryVideoArtistChanged({
      name: params.artistName,
      mbid: params.artistMbId || row.artist_mbid || null,
    });

    await this.ensureVideoThumbnailSidecar({
      artistId: params.artistId,
      albumId: albumIdForFile,
      mediaId: params.providerTrackId,
      mediaPath: dest,
      libraryRoot: organizedVideoRoot,
      provider: params.provider,
      providerId: params.providerTrackId,
      quality: derivedVideoQuality,
      namingTemplate: videoNamingTemplate,
      libraryFileId,
    });

    return true;
  }

  /** Facade over album-organize-helpers (kept for callers/tests that poke the class). */
  private static loadProviderTrackIdSet(albumIds: string[], provider = ""): Set<string> {
    return loadProviderTrackIdSet(albumIds, provider);
  }

  /** Facade over album-organize-helpers (kept for callers/tests that poke the class). */
  private static resolveMatchedCanonicalAlbumTrackRow(params: {
    provider: string;
    trackId: string;
    releaseMbid: string;
    fallbackAlbumId: string;
    fallbackAlbumIds?: string[];
    fallbackArtistId: string;
    fallbackQuality: string | null;
  }): MatchedAlbumTrackRow | null {
    return resolveMatchedCanonicalAlbumTrackRow(params);
  }

  /**
   * Retroactively prune disabled metadata files (covers, NFO, lyrics, etc.)
   * based on the current configuration. One implementation: LibraryFilesService.
   */
  public static async pruneDisabledMetadata(): Promise<void> {
    console.log("[Organizer] Pruning disabled metadata files...");

    // TrackFiles is audio and video only (Lidarr invariant).
    await withSqliteWriteGate(() => db.prepare("DELETE FROM TrackFiles WHERE file_type NOT IN ('track', 'video')").run(), "import:sidecar-facts");

    const artists = db.prepare(`
      SELECT artist_id AS id FROM MetadataFiles UNION SELECT artist_id FROM LyricFiles
    `).all() as Array<{ id: string }>;
    let deleted = 0;
    for (const artist of artists) {
      deleted += LibraryFilesService.pruneDisabledMetadataFiles(artist.id).deleted;
    }
    console.log(`[Organizer] Pruned ${deleted} disabled metadata file(s).`);
  }

  private static canonicalizeCaseOnDisk(targetDir: string, rootPath: string): void {
    if (!isCaseInsensitivePath(rootPath)) return;
    const base = path.basename(targetDir);
    const parent = path.dirname(targetDir);
    if (!fs.existsSync(parent)) return;
    try {
      const entries = fs.readdirSync(parent);
      const caseMatch = entries.find((e) => e.toLowerCase() === base.toLowerCase() && e !== base);
      if (caseMatch) {
        const fromPath = path.join(parent, caseMatch);
        if (sameDirectoryEntry(fromPath, targetDir)) {
          renameToCanonicalCase(fromPath, targetDir);
        }
      }
    } catch {
      // ignore rename errors during path canonicalization
    }
  }

  private static ensureDir(dirPath: string) {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    // Enforce container app ownership for NFSv4 mounts.
    // On TrueNAS, this ensures created directories are writable by the app UID.
    // Whether running as root (chown succeeds) or as UID 568 (chown from 568 to 568),
    // this normalizes ownership so subsequent file operations don't fail with EPERM.
    const puid = process.env.PUID || "568";
    const pgid = process.env.PGID || "568";
    try {
      if (!/^\d+$/.test(puid) || !/^\d+$/.test(pgid)) return;
      execFileSync("chown", [`${puid}:${pgid}`, dirPath], { stdio: "ignore", timeout: 10_000 });
    } catch {
      // Silently ignore chown failures (e.g., on non-Unix systems)
    }
  }

  private static isMediaFile(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    if (!ext) return false;
    return this.AUDIO_EXTENSIONS.has(ext) || this.VIDEO_EXTENSIONS.has(ext);
  }

  private static findFilesRecursively(dir: string): string[] {
    const results: string[] = [];
    if (!fs.existsSync(dir)) return results;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...this.findFilesRecursively(fullPath));
        continue;
      }
      if (this.isMediaFile(fullPath)) results.push(fullPath);
    }
    return results;
  }


  /**
   * Previous file of this release track only. Stereo and spatial stay
   * siblings: a spatial import must not retire the stereo copy.
   * Listing happens before the folder lock so the old file's folder can be
   * held without nesting locks. Bytes are removed under the HDD permit;
   * the row delete stays inside the write gate.
   */
  private static previousReleaseTrackFiles(params: Parameters<typeof OrganizerService.releaseTrackReplacement>[0]): RetiredLibraryFile[] {
    const target = this.releaseTrackReplacement(params);
    return target ? listPreviousReleaseTrackFiles(target) : [];
  }

  private static releaseTrackReplacement(params: {
    trackMbid: string | null;
    releaseMbid: string | null;
    mediumPosition: number | null;
    position: number | null;
    librarySlot: string | null;
    newFilePath: string;
  }): ReleaseTrackReplacement | null {
    const librarySlot = params.librarySlot === "spatial"
      ? "spatial"
      : params.librarySlot === "stereo"
        ? "stereo"
        : null;
    if (!librarySlot) return null;
    const trackId = resolveReleaseTrackId({
      trackMbid: params.trackMbid,
      releaseMbid: params.releaseMbid,
      mediumPosition: params.mediumPosition,
      position: params.position,
    });
    return trackId == null ? null : { trackId, librarySlot, newFilePath: params.newFilePath };
  }

  private static normalizeResolvedPath(filePath: string): string {
    const resolved = path.resolve(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  private static getExpectedLinkedSidecarPath(
    mediaPath: string,
    fileType: "lyrics" | "video_thumbnail",
    lyricExtension: LyricSidecarExtension = SYNCHRONIZED_LYRIC_EXTENSION,
  ): string {
    if (fileType === "lyrics") {
      return mediaPath.replace(new RegExp(`${path.extname(mediaPath)}$`), lyricExtension);
    }

    return path.join(path.dirname(mediaPath), `${path.parse(mediaPath).name}.jpg`);
  }

  /**
   * Reconcile a static video thumbnail from the canonical recording's selected
   * artwork source. Source selection remains in refresh/match.
   */
  private static async ensureVideoThumbnailSidecar(params: {
    artistId: string;
    albumId?: string | null;
    mediaId: string;
    mediaPath: string;
    libraryRoot: string;
    provider: string;
    providerId: string;
    quality?: string | null;
    namingTemplate?: string | null;
    libraryFileId?: number | null;
  }): Promise<void> {
    const metadataConfig = Config.getMetadataConfig();
    if (!metadataConfig.save_video_thumbnail && metadataConfig.embed_video_thumbnail === false) {
      return;
    }

    const persistentCoverPath = metadataConfig.save_video_thumbnail
      ? await this.relocateLinkedSidecar({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId,
        mediaPath: params.mediaPath,
        libraryRoot: params.libraryRoot,
        fileType: "video_thumbnail",
        quality: params.quality || null,
        namingTemplate: params.namingTemplate || null,
      })
      : null;
    const transientCoverPath = persistentCoverPath
      ? null
      : path.join(path.dirname(params.mediaPath), `.${path.parse(params.mediaPath).name}.embed-thumb.jpg`);
    const coverPath = persistentCoverPath || transientCoverPath;
    if (!coverPath) {
      return;
    }

    try {
      await downloadVideoThumbnail(
        "",
        (metadataConfig.video_thumbnail_resolution || "origin") as any,
        coverPath,
        {
          provider: params.provider,
          providerId: params.providerId,
        },
      );
    } catch (error) {
      console.warn(`[Organizer] Failed to sync cached video thumbnail for ${params.provider}:${params.providerId}:`, error);
    }

    if (persistentCoverPath && fs.existsSync(persistentCoverPath)) {
      await this.upsertLibraryFile({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId,
        filePath: persistentCoverPath,
        libraryRoot: params.libraryRoot,
        fileType: "video_thumbnail",
        quality: params.quality || null,
        namingTemplate: params.namingTemplate || null,
        expectedPath: persistentCoverPath,
      });
    }

    if (metadataConfig.embed_video_thumbnail !== false && fs.existsSync(coverPath)) {
      const embedded = await embedVideoThumbnail(params.mediaPath, coverPath);
      if (!embedded) {
        console.warn(`[Organizer] Failed to embed video thumbnail for ${params.providerId}`);
      } else if (params.libraryFileId != null) {
        const stat = await readLibraryFileStat(params.mediaPath);
        if (stat) {
          await withSqliteWriteGate(() => db.prepare(`
            UPDATE TrackFiles
            SET file_size = ?, modified_at = ?, verified_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(stat.size, stat.modifiedAt, params.libraryFileId), "import:sidecar-facts");
        }
      }
    }

    if (!persistentCoverPath && transientCoverPath && fs.existsSync(transientCoverPath)) {
      fs.rmSync(transientCoverPath, { force: true });
    }
  }

  private static async relocateLinkedSidecar(params: {
    artistId: string;
    albumId?: string | null;
    mediaId: string;
    mediaPath: string;
    libraryRoot: string;
    fileType: "lyrics" | "video_thumbnail";
    quality?: string | null;
    namingTemplate?: string | null;
  }): Promise<string> {
    let expectedPath = this.getExpectedLinkedSidecarPath(params.mediaPath, params.fileType);
    const canonicalIdentity = resolveLibraryFileIdentity({
      artistId: params.artistId,
      albumId: params.albumId || null,
      mediaId: params.mediaId,
      libraryRoot: params.libraryRoot,
      fileType: params.fileType,
      quality: params.quality || null,
    });
    const librarySlot = canonicalIdentity.librarySlot;

    // Linked sidecars live in their own tables: lyrics in
    // LyricFiles, image/other sidecars in MetadataFiles — never TrackFiles
    // (track/video media only). LyricFiles has no file_type column (the table
    // *is* the type), so that filter only applies to MetadataFiles.
    const sidecarTable = params.fileType === "lyrics" ? "LyricFiles" : "MetadataFiles";
    const sidecarFileTypeClause = sidecarTable === "LyricFiles" ? "" : "AND file_type = ?";
    const sidecarMatchValues = [
      canonicalIdentity.provider || "",
      canonicalIdentity.providerEntityType || params.fileType,
      canonicalIdentity.providerId || params.mediaId,
      ...(sidecarTable === "LyricFiles" ? [] : [params.fileType]),
      librarySlot,
      params.libraryRoot,
    ];

    const sidecars = db.prepare(`
      SELECT id, file_path, library_root
      FROM ${sidecarTable}
      WHERE provider = ?
        AND provider_entity_type = ?
        AND provider_id = ?
        ${sidecarFileTypeClause}
        AND library_slot IS ?
        AND COALESCE(library_root, '') = COALESCE(?, '')
      ORDER BY CASE WHEN file_path = ? THEN 0 ELSE 1 END, last_updated DESC, id DESC
    `).all(
      ...sidecarMatchValues,
      expectedPath,
    ) as Array<{
      id: number;
      file_path: string;
      library_root: string;
    }>;

    if (params.fileType === "lyrics") {
      const adjacent = findAdjacentLyricSidecar(params.mediaPath, { normalizeExtension: true });
      const tracked = sidecars
        .map((sidecar) => readLyricSidecar(resolveStoredLibraryPath({
          filePath: sidecar.file_path,
          libraryRoot: sidecar.library_root,
        })))
        .filter((sidecar) => sidecar != null)
        .sort((left, right) => Number(right.synchronized) - Number(left.synchronized))[0];
      const selected = adjacent || tracked;
      if (selected) {
        expectedPath = this.getExpectedLinkedSidecarPath(
          params.mediaPath,
          params.fileType,
          selected.extension,
        );
      }
    }

    const normalizedExpectedPath = this.normalizeResolvedPath(expectedPath);

    let hasExpectedSidecar = fs.existsSync(expectedPath);

    for (const sidecar of sidecars) {
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: sidecar.file_path,
        libraryRoot: sidecar.library_root,
      });
      const normalizedResolvedPath = this.normalizeResolvedPath(resolvedFilePath);

      if (!fs.existsSync(resolvedFilePath)) {
        await withSqliteWriteGate(() => db.prepare(`DELETE FROM ${sidecarTable} WHERE id = ?`).run(sidecar.id), "import:sidecar-facts");
        continue;
      }

      if (normalizedResolvedPath === normalizedExpectedPath || this.isSameFile(resolvedFilePath, expectedPath)) {
        hasExpectedSidecar = true;
        continue;
      }

      try {
        if (!hasExpectedSidecar) {
          await this.moveFileCrossDevice(resolvedFilePath, expectedPath);
          hasExpectedSidecar = true;

          const sourceRoot = this.resolveLibraryRoot(resolvedFilePath, sidecar.library_root);
          if (sourceRoot) {
            removeEmptyParents(path.dirname(resolvedFilePath), sourceRoot);
          }
        } else {
          removeLibraryFile(resolvedFilePath);

          const sourceRoot = this.resolveLibraryRoot(resolvedFilePath, sidecar.library_root);
          if (sourceRoot) {
            removeEmptyParents(path.dirname(resolvedFilePath), sourceRoot);
          }
        }
      } catch (error) {
        console.warn(`[Organizer] Failed to relocate ${params.fileType} sidecar ${resolvedFilePath}`, error);
      }
    }

    if (fs.existsSync(expectedPath)) {
      await this.upsertLibraryFile({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId,
        filePath: expectedPath,
        libraryRoot: params.libraryRoot,
        fileType: params.fileType,
        quality: params.quality || null,
        namingTemplate: params.namingTemplate || null,
        expectedPath,
      });

      await withSqliteWriteGate(() => db.prepare(`
        DELETE FROM ${sidecarTable}
        WHERE provider = ?
          AND provider_entity_type = ?
          AND provider_id = ?
          ${sidecarFileTypeClause}
          AND library_slot IS ?
          AND COALESCE(library_root, '') = COALESCE(?, '')
          AND file_path != ?
      `).run(
        ...sidecarMatchValues,
        expectedPath,
      ), "import:sidecar-facts");
    }

    return expectedPath;
  }

  /** The destination folder names its release (`{mbid-…}`); the caller's
   * release must agree with it. Without a known release nothing is moved. */
  private static resolveSidecarFolderRelease(
    expectedPath: string,
    releaseMbid?: string | null,
    releaseGroupMbid?: string | null,
  ): { releaseMbid: string; releaseGroupMbid: string | null } | null {
    const folderMbid = [...path.basename(path.dirname(expectedPath)).matchAll(/\{mbid-([0-9a-f-]{36})\}/gi)]
      .map((match) => match[1].toLowerCase()).pop() ?? null;
    const requested = String(releaseMbid || "").trim().toLowerCase() || null;
    if (requested && folderMbid && requested !== folderMbid) {
      // The folder on disk is what the sidecar sits in; it decides.
      console.warn(`[Organizer] Sidecar release ${requested} differs from folder release ${folderMbid}; using the folder for ${expectedPath}`);
    }
    const mbid = folderMbid ?? requested;
    if (!mbid) return null;
    const edition = db.prepare(`SELECT album.mbid AS release_group_mbid FROM AlbumEditions edition
      LEFT JOIN Albums album ON album.id = edition.release_group_id WHERE edition.mbid = ?`)
      .get(mbid) as { release_group_mbid: string | null } | undefined;
    if (!edition && mbid !== requested) return null;
    return { releaseMbid: mbid, releaseGroupMbid: edition?.release_group_mbid ?? (String(releaseGroupMbid || "").trim() || null) };
  }

  /**
   * Resolve and fetch an album's animated cover after its audio is filed. A
   * fetch failure leaves the import as it is; the metadata backfill retries.
   */
  static async saveAlbumVideoCover(request: AlbumVideoCoverRequest): Promise<void> {
    const metadataConfig = Config.getMetadataConfig();
    if (!metadataConfig.save_album_cover || !fs.existsSync(request.albumDir)) return;
    const videoCoverId = await resolveAlbumVideoCoverForLibrary({
      storedVideoCover: request.storedVideoCover,
      provider: request.provider,
      providerAlbumId: request.providerAlbumId,
      releaseGroupMbid: request.releaseGroupMbid,
    });
    if (!videoCoverId) return;
    const videoCoverPath = path.join(request.albumDir, getAlbumVideoCoverName(metadataConfig.album_cover_name || "cover.jpg"));
    await this.relocateSingletonSidecar({
      artistId: request.artistId,
      albumId: request.albumId,
      expectedPath: videoCoverPath,
      libraryRoot: request.libraryRoot,
      fileType: "video_cover",
      releaseMbid: request.releaseMbid,
      releaseGroupMbid: request.releaseGroupMbid,
    });
    if (fs.existsSync(videoCoverPath)) return;
    // Saved sidecar artwork always uses the highest available resolution,
    // independent of metadata.album_cover_resolution (which only caps the
    // UI's cached display thumbnail — see media-cover-service.ts).
    try {
      await downloadAlbumVideoCover(String(videoCoverId), "origin", videoCoverPath, {
        provider: request.provider,
        providerAlbumId: request.providerAlbumId,
        releaseGroupMbid: request.releaseGroupMbid,
      });
      if (fs.existsSync(videoCoverPath)) {
        await this.upsertLibraryFile({
          artistId: request.artistId,
          libraryId: request.libraryId,
          albumId: request.albumId,
          mediaId: null,
          filePath: videoCoverPath,
          libraryRoot: request.libraryRoot,
          fileType: "video_cover",
          quality: null,
          namingTemplate: null,
          expectedPath: videoCoverPath,
        });
      }
    } catch (error) {
      console.warn(`[Organizer] Failed to fetch album video cover for ${request.albumId}; audio already filed:`, error);
    }
  }

  private static async relocateSingletonSidecar(params: {
    artistId: string;
    albumId?: string | null;
    expectedPath: string;
    libraryRoot: string;
    fileType: "cover" | "video_cover" | "nfo";
    quality?: string | null;
    namingTemplate?: string | null;
    /** The exact release the destination folder belongs to. Album-level
     * sidecars are owned by one release; another release's file is never
     * moved here or re-owned. Required whenever albumId is given. */
    releaseMbid?: string | null;
    releaseGroupMbid?: string | null;
  }): Promise<string> {
    const normalizedExpectedPath = this.normalizeResolvedPath(params.expectedPath);
    const release = params.albumId
      ? this.resolveSidecarFolderRelease(params.expectedPath, params.releaseMbid, params.releaseGroupMbid)
      : null;
    const artistMbid = resolveArtistMbid(params.artistId);
    if (!artistMbid) {
      throw new Error(`[Organizer] Cannot resolve canonical artist MBID for ${params.artistId}`);
    }
    // Cover/video_cover/nfo singleton sidecars live in MetadataFiles. The clean
    // schema keys them by canonical release ids or provider_id, never by the
    // retired album_id/media_id shadow columns.
    const slotValue = "stereo";
    const scopedRows = params.albumId
      ? db.prepare(`
        SELECT id, file_path, library_root
        FROM MetadataFiles
        WHERE (canonical_release_mbid = ? OR file_path = ?)
          AND canonical_track_mbid IS NULL
          AND canonical_recording_mbid IS NULL
          AND library_slot = ?
          AND COALESCE(library_root, '') = COALESCE(?, '')
          AND file_type = ?
        ORDER BY CASE WHEN file_path = ? THEN 0 ELSE 1 END, last_updated DESC, id DESC
      `).all(release?.releaseMbid ?? null, params.expectedPath, slotValue, params.libraryRoot, params.fileType, params.expectedPath)
      : db.prepare(`
        SELECT id, file_path, library_root
        FROM MetadataFiles
        WHERE artist_id = ?
          AND canonical_release_group_mbid IS NULL
          AND canonical_release_mbid IS NULL
          AND canonical_track_mbid IS NULL
          AND canonical_recording_mbid IS NULL
          AND provider_id IS NULL
          AND library_slot = ?
          AND COALESCE(library_root, '') = COALESCE(?, '')
          AND file_type = ?
        ORDER BY CASE WHEN file_path = ? THEN 0 ELSE 1 END, last_updated DESC, id DESC
      `).all(artistMbid, slotValue, params.libraryRoot, params.fileType, params.expectedPath);

    let hasExpectedSidecar = fs.existsSync(params.expectedPath);

    for (const sidecar of scopedRows as Array<{ id: number; file_path: string; library_root: string }>) {
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: sidecar.file_path,
        libraryRoot: sidecar.library_root,
      });
      const normalizedResolvedPath = this.normalizeResolvedPath(resolvedFilePath);

      if (!fs.existsSync(resolvedFilePath)) {
        await withSqliteWriteGate(() => db.prepare("DELETE FROM MetadataFiles WHERE id = ?").run(sidecar.id), "import:sidecar-facts");
        continue;
      }

      if (normalizedResolvedPath === normalizedExpectedPath || this.isSameFile(resolvedFilePath, params.expectedPath)) {
        hasExpectedSidecar = true;
        continue;
      }

      try {
        const sourceDir = path.dirname(resolvedFilePath);
        const destDir = path.dirname(params.expectedPath);
        const siblingEditionFolder = this.normalizeResolvedPath(sourceDir) !== this.normalizeResolvedPath(destDir)
          && LibraryFilesService.directoryHasTrackedMedia(sourceDir);

        if (siblingEditionFolder) {
          // Artwork belongs to an exact edition. A sibling folder's cover can
          // be different even when both folders share one release group.
          if (params.fileType === "cover" || params.fileType === "video_cover") {
            continue;
          }
          if (!hasExpectedSidecar) {
            await withAlbumFolders([sourceDir, destDir], this.importDiskMeta(), () => withHddIoPermit(this.importDiskMeta(), async () => {
              this.ensureDir(destDir);
              fs.copyFileSync(resolvedFilePath, params.expectedPath);
            }));
            hasExpectedSidecar = true;
          }
          continue;
        }

        if (!hasExpectedSidecar) {
          await this.moveFileCrossDevice(resolvedFilePath, params.expectedPath);
          hasExpectedSidecar = true;
        } else {
          fs.rmSync(resolvedFilePath, { force: true });
        }

        const sourceRoot = this.resolveLibraryRoot(resolvedFilePath, sidecar.library_root);
        if (sourceRoot) {
          removeEmptyParents(path.dirname(resolvedFilePath), sourceRoot);
        }
      } catch (error) {
        console.warn(`[Organizer] Failed to relocate ${params.fileType} sidecar ${resolvedFilePath}`, error);
      }
    }

    if (fs.existsSync(params.expectedPath)) {
      await this.upsertLibraryFile({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: null,
        filePath: params.expectedPath,
        libraryRoot: params.libraryRoot,
        fileType: params.fileType,
        quality: params.quality || null,
        namingTemplate: params.namingTemplate || null,
        expectedPath: params.expectedPath,
        canonicalReleaseGroupMbid: release?.releaseGroupMbid ?? null,
        canonicalReleaseMbid: release?.releaseMbid ?? null,
      });

      if (params.albumId && release) {
        const leftover = db.prepare(`
          SELECT id, file_path, library_root
          FROM MetadataFiles
          WHERE canonical_release_mbid = ?
            AND canonical_track_mbid IS NULL
            AND canonical_recording_mbid IS NULL
            AND library_slot = ?
            AND COALESCE(library_root, '') = COALESCE(?, '')
            AND file_type = ?
            AND file_path != ?
        `).all(release.releaseMbid, slotValue, params.libraryRoot, params.fileType, params.expectedPath) as Array<{
          id: number;
          file_path: string;
          library_root: string;
        }>;
        for (const row of leftover) {
          const leftoverPath = resolveStoredLibraryPath({
            filePath: row.file_path,
            libraryRoot: row.library_root,
          });
          if (!fs.existsSync(leftoverPath)) {
            await withSqliteWriteGate(() => db.prepare("DELETE FROM MetadataFiles WHERE id = ?").run(row.id), "import:sidecar-facts");
          }
        }
      } else if (!params.albumId) {
        await withSqliteWriteGate(() => db.prepare(`
          DELETE FROM MetadataFiles
          WHERE artist_id = ?
            AND canonical_release_group_mbid IS NULL
            AND canonical_release_mbid IS NULL
            AND canonical_track_mbid IS NULL
            AND canonical_recording_mbid IS NULL
            AND provider_id IS NULL
            AND library_slot = ?
            AND COALESCE(library_root, '') = COALESCE(?, '')
            AND file_type = ?
            AND file_path != ?
        `).run(artistMbid, slotValue, params.libraryRoot, params.fileType, params.expectedPath), "import:sidecar-facts");
      }
    }

    return params.expectedPath;
  }

  /**
   * Remove same-name, same-extension media siblings that differ only in path
   * spelling (case). File I/O only: call under the album-folder lock and an HDD
   * I/O permit, before the SQLite write gate. Returns the paths it removed so
   * the caller's write transaction can forget their rows with
   * `forgetSiblingMediaVariantRows`.
   */
  private static unlinkSiblingMediaVariants(newFilePath: string): string[] {
    const targetPath = path.resolve(newFilePath);
    const targetDir = path.dirname(targetPath);
    const targetStem = path.parse(targetPath).name;
    if (!fs.existsSync(targetDir)) {
      return [];
    }

    const removed: string[] = [];
    for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }

      const siblingPath = path.join(targetDir, entry.name);
      if (path.resolve(siblingPath) === targetPath) {
        continue;
      }

      const siblingExt = path.extname(entry.name).toLowerCase();
      const isMediaSibling = this.AUDIO_EXTENSIONS.has(siblingExt) || this.VIDEO_EXTENSIONS.has(siblingExt);
      if (!isMediaSibling || siblingExt !== path.extname(targetPath).toLowerCase() || path.parse(entry.name).name !== targetStem) {
        continue;
      }

      try {
        // On a case-insensitive filesystem the "sibling" is the new file itself.
        const sibling = fs.statSync(siblingPath);
        const target = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
        if (target && sibling.ino === target.ino && sibling.dev === target.dev) continue;
        removeLibraryFile(siblingPath);
        removed.push(siblingPath);
        console.log(`[Organizer] Deleted conflicting media variant: ${siblingPath}`);
      } catch (error) {
        console.warn(`[Organizer] Failed to delete conflicting media variant: ${siblingPath}`, error);
      }
    }
    return removed;
  }

  /** Database half of `unlinkSiblingMediaVariants`. Runs inside the import write transaction. */
  private static forgetSiblingMediaVariantRows(removedPaths: readonly string[], newFilePath: string, fileType: "track" | "video") {
    for (const siblingPath of removedPaths) {
      const siblingLibraryFiles = db.prepare(
        `SELECT id, artist_metadata_id AS artist_id, NULL AS album_id, provider_id AS media_id, quality
         FROM TrackFiles
         WHERE file_path = ? AND file_type = ?`
      ).all(siblingPath, fileType) as Array<{
        id: number;
        artist_id: number;
        album_id: number | null;
        media_id: number | null;
        quality: string | null;
      }>;

      for (const siblingRow of siblingLibraryFiles) {
        try {
          recordHistoryEvent({
            artistId: siblingRow.artist_id,
            albumId: siblingRow.album_id,
            mediaId: siblingRow.media_id,
            libraryFileId: siblingRow.id,
            eventType: HISTORY_EVENT_TYPES.TrackFileDeleted,
            quality: siblingRow.quality,
            data: {
              deletedPath: siblingPath,
              replacementPath: newFilePath,
              fileType,
            },
          });
        } catch (historyError) {
          console.warn(`[Organizer] Failed to record sibling ${fileType} delete history for ${siblingPath}:`, historyError);
        }
      }

      db.prepare("DELETE FROM TrackFiles WHERE file_path = ? AND file_type = ?").run(siblingPath, fileType);
    }
  }

  /**
   * Inline layout uses one primary path per audio stem + Plex type. When another
   * provider already owns that path, the better offer stays: "skip" keeps the
   * occupant, a row is the occupant to retire once the new video is in place.
   */
  private static videoDestinationOccupant(params: {
    destPath: string;
    incomingProvider: string;
    incomingProviderId: string;
    incomingQuality: string | null;
  }): VideoOccupant | "skip" | null {
    const existing = db.prepare(`
      SELECT id, artist_metadata_id AS artist_id, provider, CAST(provider_id AS TEXT) AS provider_id,
             quality, file_path, library_root
      FROM TrackFiles
      WHERE file_type = 'video'
        AND (
          file_path = ?
          OR expected_path = ?
        )
      LIMIT 1
    `).get(params.destPath, params.destPath) as VideoOccupant | undefined;
    if (!existing || String(existing.provider_id || "") === String(params.incomingProviderId)) return null;

    const compare = compareVideoOffersByQualityThenProvider(
      {
        provider: params.incomingProvider,
        quality: params.incomingQuality,
        provider_id: params.incomingProviderId,
      },
      {
        provider: String(existing.provider || ""),
        quality: existing.quality,
        provider_id: String(existing.provider_id || ""),
      },
    );
    // compare < 0 ⇒ incoming ranks better; >= 0 ⇒ keep the occupant.
    if (compare < 0) return existing;
    console.log(
      `[Organizer] Skipping video ${params.incomingProviderId}; preferred offer already at ${params.destPath}`,
    );
    return "skip";
  }

  private static retireReplacedVideo(existing: VideoOccupant, destPath: string): void {
    const resolvedExisting = resolveStoredLibraryPath({
      filePath: existing.file_path,
      libraryRoot: existing.library_root,
    });
    for (const ext of [".jpg", ".png", ".nfo"]) {
      removeLibraryFile(resolvedExisting.replace(/\.mp4$/i, ext));
    }
    if (!this.isSameFile(resolvedExisting, destPath)) removeLibraryFile(resolvedExisting);
    try {
      recordHistoryEvent({
        artistId: existing.artist_id,
        albumId: null,
        mediaId: existing.provider_id,
        libraryFileId: existing.id,
        eventType: HISTORY_EVENT_TYPES.TrackFileDeleted,
        quality: existing.quality,
        data: {
          deletedPath: resolvedExisting,
          replacementPath: destPath,
          fileType: "video",
          reason: "primary_inline_video_upgrade",
        },
      });
    } catch (historyError) {
      console.warn(`[Organizer] Failed to record replaced video history for ${existing.provider_id}:`, historyError);
    }
    db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(existing.id);
    const stemPrefix = resolvedExisting.replace(/\.mp4$/i, "");
    db.prepare(`
      DELETE FROM TrackFiles
      WHERE file_type IN ('video_thumbnail', 'nfo')
        AND (
          file_path = ?
          OR file_path = ?
          OR (
            provider_entity_type = 'video'
            AND provider_id = CAST(? AS TEXT)
          )
        )
    `).run(`${stemPrefix}.jpg`, `${stemPrefix}.nfo`, String(existing.provider_id || ""));
    console.log(`[Organizer] Replaced ${existing.provider_id} at ${destPath} with a better offer`);
  }

  /** Return the library root that contains the given absolute path, or null. */
  private static resolveLibraryRoot(filePath: string, libraryRoot?: string | null): string | null {
    const mappedRoot = resolveLibraryRootPath(libraryRoot, filePath);
    if (mappedRoot) return mappedRoot;

    const resolved = path.resolve(filePath);
    for (const root of [Config.getMusicPath(), Config.getVideoPath(), Config.getSpatialPath()]) {
      if (root && resolved.startsWith(path.resolve(root))) return root;
    }
    return null;
  }

  private static importDiskMeta(): DiskAdmissionMeta {
    return { role: "import", commandId: 0, reason: "import album file" };
  }

  /** Hold every album folder a placement touches until `fn` finishes, including its database write. */
  private static holdImportFolders<T>(files: readonly string[], fn: () => Promise<T>): Promise<T> {
    return withAlbumFolders(files.map((file) => path.dirname(file)), OrganizerService.importDiskMeta(), fn);
  }

  /** Throws when the downloaded audio cannot be the song its service lists. */
  private static async refuseOtherMusic(input: {
    provider: string | null | undefined;
    providerId: string | null | undefined;
    canonicalTrackMbid: string | null | undefined;
    duration: number | null | undefined;
  }): Promise<void> {
    const provider = input.provider || getDefaultStreamingSource();
    const lengths = db.prepare(`
      SELECT source.duration_ms / 1000.0 AS source, track.length_ms / 1000.0 AS track
      FROM ProviderItems source LEFT JOIN Tracks track ON track.mbid = ?
      WHERE source.provider = ? AND source.entity_type = 'track' AND source.provider_id = ?
    `).get(input.canonicalTrackMbid ?? null, provider, input.providerId ?? null) as
      { source: number | null; track: number | null } | undefined;
    const otherMusic = describeOtherLength({ file: input.duration, source: lengths?.source, track: lengths?.track });
    if (!otherMusic) return;
    await rejectDeliveredOffer(db, { provider, entityType: "track", providerId: String(input.providerId) }, otherMusic);
    throw new Error(otherMusic);
  }

  /** The download can be older than the file: curation may have moved a better copy here since. */
  private static async refuseLesserCopy(
    params: Parameters<typeof OrganizerService.releaseTrackReplacement>[0],
    metrics: Awaited<ReturnType<typeof parseAudioFile>>,
  ): Promise<void> {
    const target = this.releaseTrackReplacement(params);
    const better = target && await findBetterReleaseTrackFile(target, observedFactsFromFile({
      codec: metrics.codec,
      bit_depth: metrics.bitDepth,
      sample_rate: metrics.sampleRate,
      bitrate: metrics.bitrate == null ? null : metrics.bitrate / 1000,
    }));
    if (better) throw new Error(`Not an upgrade: the library keeps the better ${path.basename(better)}`);
  }

  private static describeOrganizeTrackFailure(error: unknown, destFile: string): string {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === "ENAMETOOLONG" || /ENAMETOOLONG|name too long/i.test(message)) {
      const name = path.basename(destFile);
      return `path component too long (${Buffer.byteLength(name, "utf8")} bytes): ${name}`;
    }
    return message;
  }

  /** Two spellings of one file: case-insensitive datasets (live: HDDs/Music), links. */
  private static isSameFile(left: string, right: string): boolean {
    try {
      const a = fs.statSync(left);
      const b = fs.statSync(right);
      return a.ino === b.ino && a.dev === b.dev;
    } catch {
      return false;
    }
  }

  private static moveFileBytes(sourcePath: string, destPath: string): void {
    this.ensureDir(path.dirname(destPath));
    libraryFoldersChanged(path.dirname(sourcePath), path.dirname(destPath));
    // Without a recycle bin the rename replaces the old file in one step.
    if (fs.existsSync(destPath) && !this.isSameFile(sourcePath, destPath)) recycleLibraryFile(destPath);
    try {
      fs.renameSync(sourcePath, destPath);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
        throw error;
      }
    }

    copyFileAtomicVerified(sourcePath, destPath);
    fs.rmSync(sourcePath, { force: true });
  }

  /** Puts a downloaded video in the library as an MP4. */
  private static async placeVideo(sourcePath: string, destPath: string): Promise<void> {
    if (path.extname(sourcePath).toLowerCase() === ".mp4") return this.moveFileCrossDevice(sourcePath, destPath);
    const converted = path.join(path.dirname(sourcePath), `${path.parse(sourcePath).name}.mp4`);
    if (!await withHddIoPermit(this.importDiskMeta(), () => convertToMp4(sourcePath, converted))) {
      throw new Error(`[Organizer] MP4 conversion failed for ${sourcePath}`);
    }
    await this.moveFileCrossDevice(converted, destPath);
    try { fs.rmSync(sourcePath, { force: true }); } catch (error) { console.warn(`[Organizer] Could not delete ${sourcePath}:`, error); }
  }

  private static async moveFileCrossDevice(sourcePath: string, destPath: string): Promise<void> {
    const meta = this.importDiskMeta();
    await withAlbumFolders([path.dirname(sourcePath), path.dirname(destPath)], meta, () =>
      withHddIoPermit(meta, async () => {
        this.moveFileBytes(sourcePath, destPath);
      }));
  }

  /** The edition has a cover of its own only where a library holds several editions of the album. */
  private static async resolveAlbumCover(params: {
    releaseMbid: string | null;
    releaseGroupMbid: string | null;
    libraryId: number | null;
  }): Promise<void> {
    const albumMbid = albumMbidForEdition(params.releaseMbid) ?? params.releaseGroupMbid;
    if (!albumMbid) return;
    await resolveAlbumArtwork({ albumMbid });
    if (params.releaseMbid && releaseGroupHasMultipleMonitoredEditions(albumMbid)
      && await resolveEditionArtwork({ releaseMbid: params.releaseMbid, libraryId: params.libraryId })) {
      discardEditionCoverIfDuplicateOfAlbum(params.releaseMbid, albumMbid);
    }
  }

  private static async writeAlbumCover(params: {
    releaseMbid: string | null;
    releaseGroupMbid: string | null;
    libraryRoot: string;
    outputPath: string;
  }): Promise<void> {
    const { libraryRoot, outputPath } = params;
    const result = await materializeMediaCoverToFile({
      libraryRoot, entityId: params.releaseMbid, coverEntity: "Edition", coverTypes: "cover", outputPath,
    });
    if (result === "missing") {
      await materializeMediaCoverToFile({ libraryRoot, entityId: params.releaseGroupMbid, coverEntity: "Album", outputPath });
    }
  }

  /**
   * Finalize cover art, ReplayGain, and embedded audio tags directly inside
   * the staging workspace BEFORE renaming files into the library. This avoids
   * rewriting library files after placement.
   */
  private static async finalizeStagedAudioBatch(params: {
    downloadPath: string;
    targetRoot: string;
    libraryId: number | null;
    artistId: string;
    artistMbid: string | null;
    releaseMbid: string | null;
    releaseGroupMbid: string | null;
    tracks: Array<{
      srcFile: string;
      destFile: string;
      librarySlot: string | null;
      quality: string | null;
      codec: string | null;
      channels: number | null;
      provider: string | null;
      providerEntityType: string | null;
      providerId: string | null;
      canonicalReleaseGroupMbid: string | null;
      canonicalReleaseMbid: string | null;
      canonicalTrackMbid: string | null;
      canonicalRecordingMbid: string | null;
    }>;
  }): Promise<{
    stagedCoverPath: string | null;
    replayGainByPath: Map<string, { trackGain: number; trackPeak: number; albumGain: number; albumPeak: number }>;
    tagResults: Map<string, StagedAudioTagResult>;
  }> {
    const metadataConfig = Config.getMetadataConfig();
    const qualityConfig = Config.getQualityConfig();
    let stagedCoverPath: string | null = null;
    const replayGainByPath = new Map<string, { trackGain: number; trackPeak: number; albumGain: number; albumPeak: number }>();

    if ((metadataConfig.save_album_cover || qualityConfig.embed_cover !== false) && params.tracks.length > 0) {
      const candidateCover = path.join(params.downloadPath, ".discogenius-cover.jpg");
      try {
        await this.resolveAlbumCover(params);
        await this.writeAlbumCover({ ...params, libraryRoot: params.targetRoot, outputPath: candidateCover });
        if (fs.existsSync(candidateCover)) {
          stagedCoverPath = candidateCover;
        }
      } catch (error) {
        console.warn("[Organizer] Failed to stage album cover before tagging:", error);
      }
    }

    if (replayGainBackfillEnabled()) {
      const stereoTracks = params.tracks.filter(
        (track) => (track.librarySlot ?? "stereo") === "stereo" && fs.existsSync(track.srcFile),
      );
      if (stereoTracks.length > 0) {
        try {
          const measurements = await measureReplayGain(stereoTracks.map((track) => track.srcFile));
          stereoTracks.forEach((track, index) => {
            const measured = measurements[index];
            if (measured) {
              replayGainByPath.set(track.srcFile, measured);
            }
          });
        } catch (error) {
          console.warn("[Organizer] Failed to measure ReplayGain in staging; continuing without ReplayGain:", error);
        }
      }
    }

    const artistMetadataId = resolveArtistMetadataId(params.artistId);
    let tagResults = new Map<string, StagedAudioTagResult>();
    if (artistMetadataId != null && params.tracks.length > 0) {
      tagResults = await AudioTagService.applyToStagedFiles(
        params.tracks.map((track) => ({
          stagedPath: track.srcFile,
          destPath: track.destFile,
          libraryRoot: params.targetRoot,
          artistMetadataId,
          artistMbid: params.artistMbid,
          releaseGroupMbid: track.canonicalReleaseGroupMbid ?? params.releaseGroupMbid,
          releaseMbid: track.canonicalReleaseMbid ?? params.releaseMbid,
          trackMbid: track.canonicalTrackMbid,
          recordingMbid: track.canonicalRecordingMbid,
          provider: track.provider,
          providerEntityType: track.providerEntityType,
          providerId: track.providerId,
          librarySlot: track.librarySlot,
          quality: track.quality,
          codec: track.codec,
          channels: track.channels,
          replayGain: replayGainByPath.get(track.srcFile) ?? null,
          coverPath: stagedCoverPath,
        })),
      );
    }

    return { stagedCoverPath, replayGainByPath, tagResults };
  }
  private static sidecarStem(filePath: string): string {
    const normalized = path.normalize(filePath);
    return path.join(path.dirname(normalized), path.basename(normalized, path.extname(normalized)));
  }

  /**
   * Release linked extras (lyrics, per-track metadata) of track files an
   * upgrade replaced, keeping all physical disk I/O outside `withSqliteWriteGate`
   * under lock order `albumFolderLock -> hddIoPermit -> sqliteWriteGate`.
   */
  static async releaseReplacedTrackExtrasAsync(input: {
    scope: DeletionScope;
    replacedTrackFileIds: readonly number[];
    linkedExtras: LinkedExtraSnapshot;
    replacementPath: string;
  }): Promise<ExtraDeletionResult> {
    const result = emptyExtraDeletionResult();
    const replaced = new Set(input.replacedTrackFileIds);
    if (replaced.size === 0 || input.linkedExtras.length === 0) {
      return result;
    }

    const keptStem = this.sidecarStem(input.replacementPath);
    type PlannedReplacedExtra = {
      table: LinkedExtraSnapshot[number]["table"];
      row: LinkedExtraSnapshot[number]["row"];
      resolvedPath: string;
      directory: string;
    };

    const byFolder = new Map<string, { directory: string; items: PlannedReplacedExtra[] }>();
    for (const { table, row } of input.linkedExtras) {
      if (row.track_file_id == null || !replaced.has(row.track_file_id)) continue;
      const { resolvedPath } = await LibraryFilesService.resolveStoredLibraryPathAsync({
        filePath: row.file_path,
        libraryRoot: row.library_root,
      });
      if (this.sidecarStem(resolvedPath) === keptStem) continue;
      const directory = path.dirname(resolvedPath);
      const folderKey = normalizeResolvedPath(directory);
      const group = byFolder.get(folderKey) ?? { directory, items: [] };
      group.items.push({ table, row, resolvedPath, directory });
      byFolder.set(folderKey, group);
    }

    if (byFolder.size === 0) {
      return result;
    }

    const diskMeta = this.importDiskMeta();
    for (const { directory, items } of byFolder.values()) {
      await withAlbumFolder(directory, diskMeta, async () => {
        const toReleaseOnly: PlannedReplacedExtra[] = [];
        const toDeleteFromDb: PlannedReplacedExtra[] = [];

        await withHddIoPermit(diskMeta, async () => {
          for (const item of items) {
            // On a case-insensitive dataset (live: HDDs/Music) a name differing
            // only in case is the replacement's own sidecar.
            if (this.isSameFile(item.resolvedPath, keptStem + path.extname(item.resolvedPath))) {
              continue;
            }

            const associations = ExtraFileService.libraryIds(item.table, item.row.id);
            if (input.scope.kind === "library") {
              const scopedLibraryId = input.scope.libraryId;
              if (!associations.includes(scopedLibraryId)) {
                if (associations.length > 0) {
                  result.retained += 1;
                  continue;
                }
              } else if (associations.some((libraryId) => libraryId !== scopedLibraryId)) {
                toReleaseOnly.push(item);
                continue;
              }
            }

            if (fs.existsSync(item.resolvedPath)) {
              try {
                removeLibraryFile(item.resolvedPath);
                result.deleted += 1;
                toDeleteFromDb.push(item);
              } catch (error) {
                console.warn(`[LibraryDelete] Failed to delete extra ${item.resolvedPath}:`, error);
                result.errors += 1;
              }
            } else {
              result.missing += 1;
              toDeleteFromDb.push(item);
            }
          }
        });

        if (toReleaseOnly.length > 0 || toDeleteFromDb.length > 0) {
          await withSqliteWriteGate(() => db.transaction(() => {
            for (const item of toReleaseOnly) {
              if (input.scope.kind === "library") {
                const current = ExtraFileService.libraryIds(item.table, item.row.id);
                if (current.includes(input.scope.libraryId)) {
                  ExtraFileService.releaseLibrary(item.table, item.row.id, input.scope.libraryId);
                  result.released += 1;
                }
              }
              result.retained += 1;
            }

            for (const item of toDeleteFromDb) {
              const current = ExtraFileService.libraryIds(item.table, item.row.id);
              let remaining: number[];
              if (input.scope.kind === "all-libraries") {
                for (const libraryId of current) {
                  ExtraFileService.releaseLibrary(item.table, item.row.id, libraryId);
                }
                result.released += current.length;
                remaining = [];
              } else if (current.includes(input.scope.libraryId)) {
                remaining = ExtraFileService.releaseLibrary(
                  item.table,
                  item.row.id,
                  input.scope.libraryId,
                ).remainingLibraryIds;
                result.released += 1;
              } else {
                remaining = current;
              }

              if (remaining.length === 0) {
                db.prepare(`DELETE FROM ${item.table} WHERE id = ?`).run(item.row.id);
              } else {
                result.retained += 1;
              }
            }
          })(), "import:replaced-track-extras");
        }
      });
    }

    return result;
  }

  private static async upsertLibraryFile(params: Omit<Parameters<typeof OrganizerService.persistLibraryFile>[0], "fileStat" | "preloadedCoverLinks" | "existingPaths" | "resolvedPaths" | "expectedPaths" | "preResolved">): Promise<number> {
    return withAlbumFolder(path.dirname(params.filePath), this.importDiskMeta(), async () => {
      const existingId = LibraryFilesService.findUnchangedTrackedAssetId(params);
      if (
        existingId != null
        && !db.prepare("SELECT 1 FROM UnmappedFiles WHERE file_path = ? LIMIT 1").get(params.filePath)
      ) {
        return existingId;
      }
      const prepared = await LibraryFilesService.prepareTrackedAssetWrite(params);
      return withSqliteWriteGate(
        () => db.transaction(() => this.persistLibraryFile({ ...params, ...prepared }))(),
        "import:file-record",
      );
    });
  }

  private static async prepareMediaFileWrite(params: Omit<Parameters<typeof OrganizerService.persistLibraryFile>[0], "fileStat" | "preloadedCoverLinks" | "existingPaths" | "resolvedPaths" | "expectedPaths" | "preResolved">) {
    const isMediaFile = params.fileType === "track" || params.fileType === "video";
    return LibraryFilesService.prepareLibraryFileUpsertAsync({
      ...params,
      sourceProvider: params.sourceProvider ?? (isMediaFile ? params.provider ?? null : null),
      removeFromUnmapped: true,
    });
  }

  private static persistLibraryFile(params: {
    artistId: string;
    libraryId?: number | null;
    albumId?: string | null;
    mediaId?: string | null;
    trackFileId?: number | null;
    filePath: string;
    libraryRoot: string;
    fileType: "track" | "video" | "cover" | "video_cover" | "video_thumbnail" | "lyrics" | "nfo";
    quality?: string | null;
    namingTemplate?: string | null;
    expectedPath?: string | null;
  bitDepth?: number | null;
  sampleRate?: number | null;
  bitrate?: number | null;
  codec?: string | null;
  videoCodec?: string | null;
  channels?: number | null;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  fingerprint?: string | null;
    provider?: string | null;
    providerEntityType?: string | null;
    providerId?: string | null;
    /** Defaults to `provider` for media files: the organizer only imports downloads. */
    sourceProvider?: string | null;
    librarySlot?: string | null;
    canonicalArtistMbid?: string | null;
    canonicalReleaseGroupMbid?: string | null;
    canonicalReleaseMbid?: string | null;
    canonicalTrackMbid?: string | null;
    canonicalRecordingMbid?: string | null;
    fileStat: LibraryFileStat | null;
    preloadedCoverLinks?: Parameters<typeof LibraryFilesService.upsertLibraryFile>[0]["preloadedCoverLinks"];
    existingPaths?: Parameters<typeof LibraryFilesService.upsertLibraryFile>[0]["existingPaths"];
    resolvedPaths?: Parameters<typeof LibraryFilesService.upsertLibraryFile>[0]["resolvedPaths"];
    expectedPaths?: Parameters<typeof LibraryFilesService.upsertLibraryFile>[0]["expectedPaths"];
    preResolved?: Parameters<typeof LibraryFilesService.upsertLibraryFile>[0]["preResolved"];
    fileHash?: string | null;
    managedTagFingerprint?: string | null;
    replaygainTrackGain?: number | null;
    replaygainTrackPeak?: number | null;
    replaygainAlbumGain?: number | null;
    replaygainAlbumPeak?: number | null;
    flacLevel8Checked?: number | null;
  }): number {
    const isMediaFile = params.fileType === "track" || params.fileType === "video";
    return LibraryFilesService.upsertLibraryFile({
      ...params,
      sourceProvider: params.sourceProvider ?? (isMediaFile ? params.provider ?? null : null),
      removeFromUnmapped: true,
    });
  }

  /**
   * Prefer the explicit job provider. Never silently fall back to the global
   * default (often TIDAL) for Apple/YouTube ids — that misnames files and
   * fetches the wrong catalog metadata.
   */
  private static resolveOrganizeStreamingProvider(
    raw: OrganizeRequest,
    providerId: string,
    type: OrganizeType,
  ): string {
    const explicit = String(raw.provider || "").trim();
    if (explicit) {
      return explicit;
    }

    const entityType = type === "album" ? "release" : type === "video" ? "video" : "track";
    const rows = db.prepare(`
      SELECT DISTINCT provider
      FROM ProviderItems
      WHERE entity_type = ?
        AND provider_id = CAST(? AS TEXT)
    `).all(entityType, providerId) as Array<{ provider?: string }>;
    const providers = rows
      .map((row) => String(row.provider || "").trim())
      .filter(Boolean);
    if (providers.length === 1) {
      return providers[0];
    }

    throw new Error(
      `Missing provider for ${entityType} ${providerId}. ` +
      `Refusing to default to ${getDefaultStreamingSource()} — requeue the download with an explicit provider.`,
    );
  }

  public static async organizeDownload(raw: OrganizeRequest): Promise<OrganizeResult> {
    const type: OrganizeType =
      raw.type === "DownloadAlbum" ? "album" :
        raw.type === "DownloadVideo" ? "video" :
          raw.type === "DownloadTrack" ? "track" :
            (raw.type as OrganizeType);

    const providerId = raw.providerId;
    if (!providerId) {
      throw new Error("Missing provider id for organizer");
    }

    const streamingProviderId = OrganizerService.resolveOrganizeStreamingProvider(raw, providerId, type as OrganizeType);
    const requestedTarget = type !== "video"
      ? validateExecutionManifest(db, { ...raw, provider: streamingProviderId })
      : null;
    const downloadPath = raw.downloadPath
      ? validateDownloadWorkspacePath(raw.downloadPath)
      : getDownloadWorkspacePath(type as OrganizeType, providerId, streamingProviderId);
    const onProgress = raw.onProgress;
    const metadataConfig = Config.getMetadataConfig();

    const musicRoot = Config.getMusicPath();
    const spatialRoot = Config.getSpatialPath();
    const videoRoot = Config.getVideoPath();

    [musicRoot, spatialRoot, videoRoot].forEach((root) => this.ensureDir(root));

    if (type === "album") {
      const offerAlbumIds = (raw.trackOffers || [])
        .map((offer) => String(offer.providerAlbumId || "").trim())
        .filter(Boolean);
      const albumIds = Array.from(new Set([
        ...providerId.split(";").map((part) => part.trim()).filter(Boolean),
        ...offerAlbumIds,
      ]));
      if (albumIds.length === 0) throw new Error("Missing tidal id");
      /**
       * Refresh the provider's album facts, but never let that fail the import.
       *
       * The audio is already downloaded and being filed. A catalogue lookup is
       * enrichment — better titles, artwork, audio variants — and the provider
       * answering 404 for one album is not a reason to lose the files. A real
       * Apple Music spatial import died exactly here on
       * "/v1/catalog/nl/albums/453015784" after the download had succeeded.
       *
       * Naming falls back to what is already stored, which is what the rest of
       * this function reads anyway.
       */
      const { RefreshAlbumService } = await import("../music/refresh-album-service.js");
      for (const albumIdVal of albumIds) {
        try {
          await RefreshAlbumService.refreshMetadata(albumIdVal, { provider: streamingProviderId });
        } catch (error) {
          console.warn(
            `[Organizer] Album metadata refresh failed for ${streamingProviderId}:${albumIdVal}; `
            + "filing the downloaded audio with the metadata already on record:",
            error,
          );
        }
      }

      // Provider-native facts for the release, plus the canonical identity its
      // accepted matches AGREE on. There is no entity_type = 'album' any more,
      // and no MBID shadow columns: one provider release can be accepted against
      // several canonical releases (edition supersets), so a disagreement yields
      // NULL and the job's own plan MBIDs below decide instead. `ORDER BY
      // updated_at LIMIT 1` would have silently bound the wrong release.
      const album = db.prepare(`
        SELECT
          (
            SELECT CASE WHEN COUNT(DISTINCT agreed_group.mbid) = 1 THEN MAX(agreed_group.artist_mbid) END
            FROM ProviderEditionMatches agreed_match
            JOIN AlbumEditions agreed_release ON agreed_release.id = agreed_match.edition_id
            JOIN Albums agreed_group ON agreed_group.id = agreed_release.release_group_id
            WHERE agreed_match.provider_edition_item_id = release_item.id
              AND agreed_match.match_state = 'accepted'
          ) AS artist_id,
          (
            SELECT CASE WHEN COUNT(DISTINCT agreed_group.mbid) = 1 THEN MAX(agreed_group.mbid) END
            FROM ProviderEditionMatches agreed_match
            JOIN AlbumEditions agreed_release ON agreed_release.id = agreed_match.edition_id
            JOIN Albums agreed_group ON agreed_group.id = agreed_release.release_group_id
            WHERE agreed_match.provider_edition_item_id = release_item.id
              AND agreed_match.match_state = 'accepted'
          ) AS mb_release_group_id,
          (
            SELECT CASE WHEN COUNT(DISTINCT agreed_release.mbid) = 1 THEN MAX(agreed_release.mbid) END
            FROM ProviderEditionMatches agreed_match
            JOIN AlbumEditions agreed_release ON agreed_release.id = agreed_match.edition_id
            WHERE agreed_match.provider_edition_item_id = release_item.id
              AND agreed_match.match_state = 'accepted'
          ) AS mbid,
          (
            SELECT variant.provider_quality_label
            FROM ProviderEditionMembers release_member
            JOIN ProviderItemAudioVariants variant
              ON variant.provider_item_id = release_member.member_item_id
            WHERE release_member.provider_edition_item_id = release_item.id
              AND variant.availability NOT IN ('unavailable', 'restricted')
              AND variant.provider_quality_label IS NOT NULL
            ORDER BY
              CASE variant.quality_class
                WHEN 'spatial' THEN 0
                WHEN 'hires-lossless' THEN 1
                WHEN 'lossless' THEN 2
                ELSE 3
              END,
              variant.id DESC
            LIMIT 1
          ) AS quality,
          release_item.volume_count AS num_volumes
        FROM ProviderItems release_item
        WHERE release_item.provider = ?
          AND release_item.entity_type = 'release'
          AND release_item.provider_id = CAST(? AS TEXT)
        LIMIT 1
      `).get(streamingProviderId, albumIds[0]) as any;
      if (!album) throw new Error(`Album ${albumIds[0]} offer not found in ProviderItems after scan`);

      const canonicalContext = this.resolveCanonicalAlbumImportContext(raw, albumIds[0]);
      // Prefer the acquisition-plan job MBIDs over any slot/ProviderItems context.
      // Competing singles that share a tip album id must not rebind the hybrid.
      const jobReleaseGroupMbid = String(raw.releaseGroupMbid || "").trim()
        || canonicalContext?.releaseGroupMbid
        || null;
      const jobReleaseMbid = String(raw.releaseMbid || "").trim()
        || canonicalContext?.releaseMbid
        || null;
      const artistContext = this.resolveCanonicalArtistForAlbum(album, jobReleaseGroupMbid);
      const artistId = artistContext.artistId;
      const artistMbId = artistContext.artistMbId;
      const resolvedArtistName = artistContext.artistName || "Unknown Artist";
      const naming = getNamingConfig();

      const requestedSlot = requestedTarget?.slot || raw.slot || canonicalContext?.slot;
      if (requestedSlot !== "stereo" && requestedSlot !== "spatial") {
        throw new Error("Audio import requires an explicit stereo or spatial destination");
      }
      const isSpatial = requestedSlot === "spatial";
      const targetRoot = requestedTarget?.rootPath || (isSpatial ? spatialRoot : musicRoot);
      const artistFolder = resolveArtistFolderForImport({
        artistId,
        artistName: resolvedArtistName,
        artistMbId,
        existingPath: artistContext.artistPath || null,
      }, targetRoot);
      const canonicalAlbumForNaming = getCanonicalAlbumMetadata({
        canonicalReleaseGroupMbid: jobReleaseGroupMbid || album.mb_release_group_id,
        canonicalReleaseMbid: jobReleaseMbid || album.mbid,
      });

      const trackTemplate = Number(canonicalAlbumForNaming?.volumeCount || canonicalContext?.volumeCount || album.num_volumes || 1) > 1
        ? naming.album_track_path_multi
        : naming.album_track_path_single;

      const sourceAlbumDir = downloadPath;
      if (!fs.existsSync(sourceAlbumDir)) {
        throw new Error(`[Organizer] Could not locate download folder for album ${providerId} in ${downloadPath}`);
      }

      const files = this.findFilesRecursively(sourceAlbumDir);
      if (files.length === 0) {
        throw new Error(`[Organizer] No media files found for album ${providerId} in ${sourceAlbumDir}`);
      }

      const audioFiles = files.filter((file) => this.AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase()));
      const matchedTrackIdsByFile = await this.matchAlbumFilesToTracks(
        albumIds.join(";"),
        audioFiles,
        canonicalContext,
        raw.trackOffers,
      );
      if (audioFiles.length > 0 && matchedTrackIdsByFile.size === 0) {
        throw new Error(`[Organizer] Could not match downloaded album files for ${providerId} to Discogenius tracks in ${sourceAlbumDir}`);
      }

      const trackOffersByProviderIdEarly = new Map<string, NonNullable<OrganizeRequest["trackOffers"]>[number]>();
      for (const offer of raw.trackOffers || []) {
        const key = String(offer.providerTrackId || "").trim();
        if (key) trackOffersByProviderIdEarly.set(key, offer);
      }

      const unmatchedAudioFiles = audioFiles.filter((srcFile) => {
        const ext = path.extname(srcFile).toLowerCase();
        const base = path.basename(srcFile, ext);
        const idFromName = /^\d+$/.test(base) ? base : null;
        const trackId = matchedTrackIdsByFile.get(srcFile) || idFromName;
        if (!trackId) return true;
        // A selected-offer download may stage the provider's entire album (or
        // retain a file from an earlier attempt). Only planned tracks have an
        // exact provenance context that the importer can stamp onto TrackFiles.
        if (raw.trackOffers?.length && !trackOffersByProviderIdEarly.has(String(trackId))) {
          return true;
        }
        // Hybrid tips with catalog MBIDs are importable even when the primary
        // album ProviderItems row cannot resolve them yet.
        const tipOffer = trackOffersByProviderIdEarly.get(String(trackId));
        if (tipOffer?.canonicalTrackMbid || tipOffer?.canonicalRecordingMbid) {
          return false;
        }
        if (jobReleaseMbid) {
          const trackRow = this.resolveMatchedCanonicalAlbumTrackRow({
            provider: canonicalContext?.provider || streamingProviderId,
            trackId,
            releaseMbid: jobReleaseMbid,
            fallbackAlbumId: albumIds[0],
            fallbackAlbumIds: albumIds,
            fallbackArtistId: artistId,
            fallbackQuality: canonicalContext?.quality || album.quality || null,
          });
          return !trackRow;
        } else {
          const placeholders = albumIds.map(() => '?').join(', ');
          const trackRow = db.prepare(`
            SELECT 1 FROM ProviderItems pi
            WHERE pi.entity_type = 'track'
              AND pi.provider_id = CAST(? AS TEXT)
              AND ${providerItemOnAnyReleaseSql(placeholders)}
            LIMIT 1
          `).get(trackId, ...albumIds) as any;
          return !trackRow;
        }
      });

      if (unmatchedAudioFiles.length > 0) {
        // Import what matched instead of failing the whole album. Failing here
        // left the album permanently "missing", so the monitoring cycle would
        // re-download and re-fail it every cycle forever (e.g. a single bonus
        // file the provider release has but the canonical MB release doesn't).
        // The import loop below already skips unmatched files, so the album's
        // real tracks still land.
        console.warn(
          `[Organizer] ${unmatchedAudioFiles.length}/${audioFiles.length} downloaded file(s) for ${providerId} were not selected or did not match a Discogenius track; importing the rest and skipping the extras.`,
        );
      }

      const totalImportableTracks = audioFiles.length - unmatchedAudioFiles.length;
      onProgress?.({
        phase: "importing",
        currentFileNum: 0,
        totalFiles: totalImportableTracks,
        statusMessage: "Importing downloaded album files",
      });

      const renderedTrackDirs: string[] = [];
      const destFiles: Array<{ trackId: string; destFile: string; ext: string }> = [];
      const trackGaps: NonNullable<OrganizeResult["trackGaps"]> = [];
      const importedStereoTrackFileIds: number[] = [];
      // provider track id -> exact TrackFiles row created/updated for it.
      const importedTrackFileIds: Record<string, number> = {};
      let sampleRelativeTrackPath: string | null = null;
      const processedEmbeddedVideoIds = new Set<string>();
      const albumTrackNamingTemplate = path.join(artistFolder, trackTemplate);
      type PlannedAlbumTrack = {
        srcFile: string;
        destFile: string;
        ext: string;
        trackId: string;
        trackRow: any;
        trackTitle: string;
        trackNumber: number | null;
        volumeNumber: number | null;
        metrics: Awaited<ReturnType<typeof parseAudioFile>>;
        derivedQuality: string;
        canonicalIdentity: ReturnType<typeof resolveLibraryFileIdentity>;
        libraryAlbumId: string;
        previousReleaseTracks: RetiredLibraryFile[];
      };
      const plannedAlbumTracks: PlannedAlbumTrack[] = [];

      files.sort((a, b) => {
        const idA = matchedTrackIdsByFile.get(a);
        const idB = matchedTrackIdsByFile.get(b);
        const offerA = idA ? trackOffersByProviderIdEarly.get(String(idA)) : undefined;
        const offerB = idB ? trackOffersByProviderIdEarly.get(String(idB)) : undefined;
        if (offerA?.volumeNum != null && offerB?.volumeNum != null && offerA.volumeNum !== offerB.volumeNum) {
          return offerA.volumeNum - offerB.volumeNum;
        }
        if (offerA?.trackNum != null && offerB?.trackNum != null && offerA.trackNum !== offerB.trackNum) {
          return offerA.trackNum - offerB.trackNum;
        }
        return path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true, sensitivity: "base" });
      });

      for (const srcFile of files) {
        const ext = path.extname(srcFile).toLowerCase();
        const base = path.basename(srcFile, ext);
        const idFromName = /^\d+$/.test(base) ? base : null;

        if (this.VIDEO_EXTENSIONS.has(ext) && idFromName) {
          if (!processedEmbeddedVideoIds.has(idFromName)) {
            processedEmbeddedVideoIds.add(idFromName);
            try {
              await this.organizeDownload({
                type: "video",
                libraryId: raw.libraryId,
                providerId: idFromName,
                downloadPath: sourceAlbumDir,
              });
            } catch (error) {
              console.warn(`[Organizer] Skipping embedded video ${idFromName} while organizing album ${providerId}:`, error);
            }
          }
          continue;
        }

        if (!this.AUDIO_EXTENSIONS.has(ext)) {
          continue;
        }

        const trackId = matchedTrackIdsByFile.get(srcFile) || idFromName;
        if (raw.trackOffers?.length && (!trackId || !trackOffersByProviderIdEarly.has(String(trackId)))) {
          continue;
        }
        const placeholders = albumIds.map(() => '?').join(', ');
        const trackOffer = trackId ? trackOffersByProviderIdEarly.get(String(trackId)) : undefined;
        // Catalog-first: bind position/title via Tracks on the job's selected
        // release. Acquisition-plan offers supply the catalog MBIDs — never trust
        // ProviderItems track/RG MBIDs for hybrid composites (those can point at
        // unrelated singles that share a tip album id).
        const fallbackReleaseMbid = jobReleaseMbid || album.mbid || null;
        const offerTrackMbid = String(trackOffer?.canonicalTrackMbid || "").trim() || null;
        const offerRecordingMbid = String(trackOffer?.canonicalRecordingMbid || "").trim() || null;

        let trackRow: MatchedAlbumTrackRow | null = null;
        if (trackId && fallbackReleaseMbid && (offerTrackMbid || offerRecordingMbid)) {
          const offered = db.prepare(`
            SELECT
              t.mbid AS canonical_track_mbid,
              t.recording_mbid AS canonical_recording_mbid,
              t.title,
              t.position AS track_number,
              t.medium_position AS volume_number
            FROM Tracks t
            WHERE t.release_mbid = ?
              AND (
                (? IS NOT NULL AND t.mbid = ?)
                OR (? IS NOT NULL AND t.recording_mbid = ?)
              )
            ORDER BY
              CASE WHEN ? IS NOT NULL AND t.mbid = ? THEN 0 ELSE 1 END,
              t.medium_position,
              t.position
            LIMIT 1
          `).get(
            fallbackReleaseMbid,
            offerTrackMbid,
            offerTrackMbid,
            offerRecordingMbid,
            offerRecordingMbid,
            offerTrackMbid,
            offerTrackMbid,
          ) as {
            canonical_track_mbid: string;
            canonical_recording_mbid: string;
            title: string;
            track_number: number;
            volume_number: number;
          } | undefined;
          if (offered) {
            trackRow = {
              id: trackId,
              album_id: jobReleaseGroupMbid || albumIds[0],
              artist_id: artistId,
              title: offered.title,
              version: null,
              explicit: null,
              quality: trackOffer?.quality || canonicalContext?.quality || album.quality || null,
              track_number: offered.track_number,
              volume_number: offered.volume_number,
              mbid: offered.canonical_recording_mbid,
              canonical_track_mbid: offered.canonical_track_mbid,
              canonical_recording_mbid: offered.canonical_recording_mbid,
            };
          }
        }

        if (!trackRow) {
          trackRow = trackId && fallbackReleaseMbid
            ? this.resolveMatchedCanonicalAlbumTrackRow({
                provider: canonicalContext?.provider || streamingProviderId,
                trackId,
                releaseMbid: fallbackReleaseMbid,
                fallbackAlbumId: albumIds[0],
                fallbackAlbumIds: albumIds,
                fallbackArtistId: artistId,
                fallbackQuality: canonicalContext?.quality || album.quality || null,
              })
            : trackId
              ? (db.prepare(`
                  SELECT
                    ${PROVIDER_RESOLVED_ALBUM_ID_SQL} AS album_id,
                    NULL AS quality,
                    CASE WHEN COUNT(DISTINCT canonical_track.title) = 1
                      THEN MAX(NULLIF(TRIM(canonical_track.title), ''))
                    END AS title,
                    MAX(pi.version) AS version,
                    MAX(pi.explicit) AS explicit,
                    CASE WHEN COUNT(DISTINCT member.position) = 1 THEN MAX(member.position) END AS track_number,
                    CASE WHEN COUNT(DISTINCT member.medium_position) = 1 THEN MAX(member.medium_position) END AS volume_number,
                    CASE WHEN COUNT(DISTINCT canonical_track.mbid) = 1 THEN MAX(canonical_track.mbid) END AS canonical_track_mbid,
                    CASE WHEN COUNT(DISTINCT canonical_recording.mbid) = 1 THEN MAX(canonical_recording.mbid) END AS canonical_recording_mbid,
                    CASE WHEN COUNT(DISTINCT canonical_artist.mbid) = 1 THEN MAX(canonical_artist.mbid) END AS artist_id
                  FROM ProviderItems pi
                  LEFT JOIN ProviderEditionMembers member ON member.member_item_id = pi.id
                  LEFT JOIN ProviderTrackMatches track_match
                    ON track_match.provider_edition_member_id = member.id
                   AND track_match.match_state = 'accepted'
                  LEFT JOIN Tracks canonical_track ON canonical_track.id = track_match.track_id
                  LEFT JOIN Recordings canonical_recording ON canonical_recording.id = track_match.recording_id
                  LEFT JOIN ArtistMetadata canonical_artist
                    ON canonical_artist.id = canonical_recording.artist_metadata_id
                  WHERE pi.entity_type = 'track'
                    AND pi.provider_id = CAST(? AS TEXT)
                    AND ${providerItemOnAnyReleaseSql(placeholders)}
                `).get(trackId, ...albumIds) as any)
              : null;
        }

        if (!trackId || !trackRow) {
          continue;
        }

        // Acquisition-plan offers outrank native ProviderItems identity for
        // hybrid/partial albums (correct catalog MBID + disc/track numbers).
        const resolvedCanonicalTrackMbid = offerTrackMbid || trackRow.canonical_track_mbid || null;
        const resolvedCanonicalRecordingMbid = offerRecordingMbid || trackRow.canonical_recording_mbid || null;

        const canonicalIdentity = resolveLibraryFileIdentity({
          artistId,
          albumId: String(jobReleaseGroupMbid || trackRow.album_id || albumIds[0]),
          mediaId: trackId,
          fileType: "track",
          quality: trackOffer?.quality || trackRow.quality || album.quality,
          libraryRoot: targetRoot,
          provider: canonicalContext?.provider || raw.provider || getDefaultStreamingSource(),
          providerEntityType: "track",
          providerId: trackId,
          librarySlot: isSpatial ? "spatial" : "stereo",
          canonicalArtistMbid: canonicalContext?.artistMbid || artistMbId || null,
          canonicalReleaseGroupMbid: jobReleaseGroupMbid,
          canonicalReleaseMbid: jobReleaseMbid,
          canonicalTrackMbid: resolvedCanonicalTrackMbid,
          canonicalRecordingMbid: resolvedCanonicalRecordingMbid,
        });
        const canonicalPosition = getCanonicalTrackPosition(canonicalIdentity.canonicalTrackMbid);
        const canonicalAlbum = getCanonicalAlbumMetadata({
          canonicalReleaseGroupMbid: canonicalIdentity.canonicalReleaseGroupMbid,
          canonicalReleaseMbid: canonicalIdentity.canonicalReleaseMbid,
        });
        const trackTitle = canonicalPosition?.title
          || trackRow.title
          || "Unknown Track";
        const trackNumber = canonicalPosition?.trackNumber
          ?? (Number(trackRow.track_number || 0) > 0 ? Number(trackRow.track_number) : null)
          ?? 0;
        const volumeNumber = canonicalPosition?.volumeNumber
          ?? (Number(trackRow.volume_number || 0) > 0 ? Number(trackRow.volume_number) : null)
          ?? 1;
        const libraryAlbumId = canonicalIdentity.canonicalReleaseGroupMbid || String(trackRow.album_id || albumIds[0]);
        const trackArtistId = String(trackRow.artist_id || artistId);
        const trackArtist = db.prepare("SELECT name, mbid FROM ArtistMetadata WHERE id = ?").get(trackArtistId) as any;
        const resolvedTrackArtistName = (trackArtist?.name as string | undefined) || resolvedArtistName;
        const trackArtistMbId = trackArtist?.mbid ? String(trackArtist.mbid) : artistMbId;
        const metrics = await parseAudioFile(srcFile);
        const derivedQuality = deriveQuality(ext, metrics);
        if (!metrics.codec || derivedQuality === "UNKNOWN" || isSpatialAudioQuality(derivedQuality) !== isSpatial) {
          throw new Error("Probed audio does not match the requested library slot");
        }

        const renderedTrackPath = renderRelativePath(trackTemplate, {
          originalFileName: path.parse(srcFile).name,
          originalTitle: path.parse(srcFile).name,
          ...getCanonicalMediumNaming(jobReleaseMbid, volumeNumber),
          artistName: resolvedArtistName,
          artistId,
          artistMbId,
          artistGenre: artistContext.artistGenre,
          albumTitle: canonicalAlbum?.title || "Unknown Album",
          albumId: libraryAlbumId,
          albumType: canonicalAlbum?.albumType || album.type || album.mb_primary || null,
          albumMbId: canonicalAlbum?.albumMbid || album.mbid || null,
          releaseGroupMbId: canonicalAlbum?.releaseGroupMbid || album.mbid || null,
          albumDisambiguation: canonicalAlbum?.disambiguation || null,
          editionTitle: canonicalAlbum?.editionTitle || canonicalAlbum?.title || "Unknown Album",
          editionDisambiguation: canonicalAlbum?.editionDisambiguation || null,
          editionMbId: canonicalAlbum?.editionMbid || jobReleaseMbid || null,
          releaseMbId: canonicalAlbum?.editionMbid || jobReleaseMbid || null,
          albumGenre: firstGenre(canonicalAlbum?.genres),
          albumYear: getReleaseYear(canonicalAlbum?.albumReleaseDate || album.release_date),
          editionYear: getReleaseYear(canonicalAlbum?.editionReleaseDate || canonicalAlbum?.releaseDate),
          releaseYear: getReleaseYear(canonicalAlbum?.releaseDate || album.release_date),
          trackTitle,
          trackId,
          trackMbId: canonicalIdentity.canonicalTrackMbid || trackRow.mbid || null,
          trackArtistName: resolvedTrackArtistName,
          trackArtistMbId,
          explicit: trackRow.explicit === 1,
          trackNumber,
          volumeNumber,
          provider: canonicalContext?.provider || raw.provider || getDefaultStreamingSource(),
          quality: derivedQuality,
          codec: metrics.codec || null,
          bitrate: metrics.bitrate || null,
          sampleRate: metrics.sampleRate || null,
          bitDepth: metrics.bitDepth || null,
          channels: metrics.channels || null,
        });
        const baseRelativeTrackPath = renderedTrackPath;
        const relativeTrackPath = renderAudioRelativePathForLibrary({
          relativePath: baseRelativeTrackPath,
          quality: derivedQuality,
          musicRoot,
          spatialRoot,
        });

        if (!sampleRelativeTrackPath) sampleRelativeTrackPath = relativeTrackPath;

        const trackDirRel = path.dirname(relativeTrackPath);
        if (trackDirRel && trackDirRel !== ".") {
          renderedTrackDirs.push(trackDirRel);
        }

        const destFile = path.join(targetRoot, artistFolder, joinCappedFileName(relativeTrackPath, ext));
        const previousReleaseTracks = this.previousReleaseTrackFiles({
          trackMbid: canonicalIdentity.canonicalTrackMbid,
          releaseMbid: canonicalIdentity.canonicalReleaseMbid,
          mediumPosition: volumeNumber,
          position: trackNumber,
          librarySlot: canonicalIdentity.librarySlot,
          newFilePath: destFile,
        });
        plannedAlbumTracks.push({
          srcFile,
          destFile,
          ext,
          trackId,
          trackRow,
          trackTitle,
          trackNumber: trackNumber ?? null,
          volumeNumber: volumeNumber ?? null,
          metrics,
          derivedQuality,
          canonicalIdentity,
          libraryAlbumId,
          previousReleaseTracks,
        });
      }

      const stagedFinalization = await this.finalizeStagedAudioBatch({
        downloadPath: sourceAlbumDir,
        targetRoot,
        libraryId: raw.libraryId ?? null,
        artistId,
        artistMbid: canonicalContext?.artistMbid || artistMbId || null,
        releaseMbid: jobReleaseMbid || canonicalContext?.releaseMbid || null,
        releaseGroupMbid: jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid || album.mb_release_group_id || null,
        tracks: plannedAlbumTracks.map((planned) => ({
          srcFile: planned.srcFile,
          destFile: planned.destFile,
          librarySlot: planned.canonicalIdentity.librarySlot ?? (isSpatial ? "spatial" : "stereo"),
          quality: planned.derivedQuality,
          codec: planned.metrics.codec || null,
          channels: planned.metrics.channels || null,
          provider: planned.canonicalIdentity.provider ?? null,
          providerEntityType: planned.canonicalIdentity.providerEntityType ?? "track",
          providerId: planned.canonicalIdentity.providerId ?? planned.trackId,
          canonicalReleaseGroupMbid: planned.canonicalIdentity.canonicalReleaseGroupMbid ?? null,
          canonicalReleaseMbid: planned.canonicalIdentity.canonicalReleaseMbid ?? null,
          canonicalTrackMbid: planned.canonicalIdentity.canonicalTrackMbid ?? null,
          canonicalRecordingMbid: planned.canonicalIdentity.canonicalRecordingMbid ?? null,
        })),
      });

      for (const planned of plannedAlbumTracks) {
        const {
          srcFile,
          destFile,
          ext,
          trackId,
          trackRow,
          trackTitle,
          trackNumber,
          volumeNumber,
          metrics,
          derivedQuality,
          canonicalIdentity,
          libraryAlbumId,
          previousReleaseTracks,
        } = planned;
        try {
        onProgress?.({
          phase: "importing",
          currentFileNum: destFiles.length + 1,
          totalFiles: totalImportableTracks,
          currentTrack: trackTitle,
          currentTrackNum: trackNumber ?? null,
          currentVolumeNum: volumeNumber ?? null,
          currentProviderTrackId: trackId ? String(trackId) : null,
          trackStatus: "downloading",
          statusMessage: `Importing ${trackTitle}`,
        });

        await this.refuseOtherMusic({ ...canonicalIdentity, duration: metrics.duration });
        await this.refuseLesserCopy({
          trackMbid: canonicalIdentity.canonicalTrackMbid,
          releaseMbid: canonicalIdentity.canonicalReleaseMbid,
          mediumPosition: volumeNumber,
          position: trackNumber,
          librarySlot: canonicalIdentity.librarySlot,
          newFilePath: destFile,
        }, metrics);

        const stagedReplayGain = stagedFinalization.replayGainByPath.get(srcFile) ?? null;
        const stagedTagResult = stagedFinalization.tagResults.get(srcFile) ?? null;
        const fileHash = await computeFileSha256(srcFile);
        const repackedFlac = raw.repackedFlacTrackKeys?.has(String(trackId)) === true ? 1 : null;

        let importedTrackFileId: number | null = null;
        let retiredReleaseTrackIds: number[] = [];
        let retiredExtras: LinkedExtraSnapshot = [];
        await this.holdImportFolders([
          srcFile,
          destFile,
          ...previousReleaseTracks.map((row) => row.resolvedPath),
        ], async () => {
        await this.moveFileCrossDevice(srcFile, destFile);

        for (const lyricExtension of LYRIC_SIDECAR_EXTENSIONS) {
          const srcLyricFile = srcFile.replace(new RegExp(`\\${ext}$`, "i"), lyricExtension);
          const destLyricFile = destFile.replace(new RegExp(`\\${ext}$`, "i"), lyricExtension);
          if (fs.existsSync(srcLyricFile)) {
            await this.moveFileCrossDevice(srcLyricFile, destLyricFile);
          }
        }

        const fileFingerprint: string | null = null;
        const { retiredReleaseTracks, removedSiblings } = await withHddIoPermit(
          this.importDiskMeta(),
          async () => ({
            retiredReleaseTracks: unlinkRetiredLibraryFiles(previousReleaseTracks, destFile, "track"),
            removedSiblings: this.unlinkSiblingMediaVariants(destFile),
          }),
        );
        // Read before the TrackFiles rows go: the extras' link is ON DELETE SET NULL.
        retiredReleaseTrackIds = retiredReleaseTracks.map((row) => row.id);
        retiredExtras = captureLinkedExtras(retiredReleaseTrackIds);

        // Batch all per-track DB writes in a single transaction.
        // This reduces ~5-6 auto-commits per track to 1 committed batch.
        const mediaIdStr = trackRow?.id ? String(trackRow.id) : trackId;
        const mediaWriteParams = {
          artistId,
          libraryId: raw.libraryId,
          albumId: libraryAlbumId,
          mediaId: mediaIdStr,
          filePath: destFile,
          fileHash,
          managedTagFingerprint: stagedTagResult?.managedTagFingerprint ?? null,
          replaygainTrackGain: stagedReplayGain?.trackGain ?? null,
          replaygainTrackPeak: stagedReplayGain?.trackPeak ?? null,
          replaygainAlbumGain: stagedReplayGain?.albumGain ?? null,
          replaygainAlbumPeak: stagedReplayGain?.albumPeak ?? null,
          flacLevel8Checked: repackedFlac,
          libraryRoot: targetRoot,
          fileType: "track" as const,
          quality: derivedQuality,
          namingTemplate: albumTrackNamingTemplate,
          expectedPath: destFile,
          bitDepth: metrics.bitDepth,
          sampleRate: metrics.sampleRate,
          bitrate: metrics.bitrate,
          codec: metrics.codec,
          channels: metrics.channels,
          duration: metrics.duration,
          fingerprint: fileFingerprint,
          provider: canonicalIdentity.provider,
          providerEntityType: canonicalIdentity.providerEntityType,
          providerId: canonicalIdentity.providerId,
          librarySlot: canonicalIdentity.librarySlot,
          canonicalArtistMbid: canonicalIdentity.canonicalArtistMbid,
          canonicalReleaseGroupMbid: canonicalIdentity.canonicalReleaseGroupMbid,
          canonicalReleaseMbid: canonicalIdentity.canonicalReleaseMbid,
          canonicalTrackMbid: canonicalIdentity.canonicalTrackMbid,
          canonicalRecordingMbid: canonicalIdentity.canonicalRecordingMbid,
        };
        const prepared = await this.prepareMediaFileWrite(mediaWriteParams);
        await withSqliteWriteGate(() => db.transaction(() => {
          const libraryFileId = this.persistLibraryFile({
            ...mediaWriteParams,
            ...prepared,
          });
          importedTrackFileId = libraryFileId;

          try {
            recordHistoryEvent({
              artistId,
              albumId: libraryAlbumId,
              mediaId: mediaIdStr,
              libraryFileId,
              eventType: HISTORY_EVENT_TYPES.TrackFileImported,
              quality: derivedQuality,
              sourceTitle: trackTitle,
              data: {
                importedPath: destFile,
              },
            });
          } catch (historyError) {
            console.warn(`[Organizer] Failed to record track import history for ${mediaIdStr}:`, historyError);
          }

          forgetRetiredLibraryFileRows(retiredReleaseTracks, destFile, "track");
          this.forgetSiblingMediaVariantRows(removedSiblings, destFile, "track");
        })(), "import:media-commit");
        });
        if (retiredExtras.length > 0 && raw.libraryId != null) {
          await this.releaseReplacedTrackExtrasAsync({
            scope: { kind: "library", libraryId: raw.libraryId },
            replacedTrackFileIds: retiredReleaseTrackIds,
            linkedExtras: retiredExtras,
            replacementPath: destFile,
          });
        }

        if (metadataConfig.save_lyrics && trackId) {
          try {
            const lyricPath = await this.relocateLinkedSidecar({
              artistId,
              albumId: libraryAlbumId,
              mediaId: trackId,
              mediaPath: destFile,
              libraryRoot: targetRoot,
              fileType: "lyrics",
              quality: trackRow?.quality || album.quality,
            });
            // Import provider-downloaded lyric sidecars when present, but do
            // not make the media import wait on one or more remote lyric
            // lookups per track. Missing sidecars are fetched by the durable
            // scheduled library-metadata backfill instead. On large albums the old
            // inline fallback could hold the import phase for many minutes
            // after every audio file was already safely organized.
            if (fs.existsSync(lyricPath)) {
              await this.upsertLibraryFile({
                artistId,
                libraryId: raw.libraryId,
                albumId: libraryAlbumId,
                mediaId: trackId,
                trackFileId: importedTrackFileId,
                filePath: lyricPath,
                libraryRoot: targetRoot,
                fileType: "lyrics",
                quality: trackRow?.quality || album.quality,
                namingTemplate: null,
                expectedPath: lyricPath,
                provider: canonicalIdentity.provider,
                providerEntityType: "track",
                providerId: trackId,
                librarySlot: canonicalIdentity.librarySlot,
                canonicalArtistMbid: canonicalIdentity.canonicalArtistMbid,
                canonicalReleaseGroupMbid: canonicalIdentity.canonicalReleaseGroupMbid,
                canonicalReleaseMbid: canonicalIdentity.canonicalReleaseMbid,
                canonicalTrackMbid: canonicalIdentity.canonicalTrackMbid,
                canonicalRecordingMbid: canonicalIdentity.canonicalRecordingMbid,
              });
            }
          } catch (error) {
            console.warn(`[Organizer] Failed to save or track lyrics for ${trackId}:`, error);
          }
        }

        destFiles.push({ trackId, destFile, ext });
        if (importedTrackFileId != null) {
          importedTrackFileIds[String(trackId)] = importedTrackFileId;
        }
        if (
          importedTrackFileId != null
          && (canonicalIdentity.librarySlot ?? (isSpatial ? "spatial" : "stereo")) === "stereo"
        ) {
          importedStereoTrackFileIds.push(importedTrackFileId);
        }
        onProgress?.({
          phase: "importing",
          currentFileNum: destFiles.length,
          totalFiles: totalImportableTracks,
          currentTrack: trackTitle,
          currentTrackNum: trackNumber ?? null,
          currentVolumeNum: volumeNumber ?? null,
          currentProviderTrackId: trackId ? String(trackId) : null,
          trackStatus: "completed",
          statusMessage: `Imported ${trackTitle}`,
        });
        } catch (error) {
          const cause = this.describeOrganizeTrackFailure(error, destFile);
          const provider = canonicalContext?.provider || raw.provider || getDefaultStreamingSource();
          trackGaps.push({
            position: trackNumber != null ? `${volumeNumber ?? 1}-${trackNumber}` : null,
            title: trackTitle,
            providerId: `${provider}:${trackId}`,
            cause,
          });
          onProgress?.({
            phase: "importing",
            currentFileNum: destFiles.length + 1,
            totalFiles: totalImportableTracks,
            currentTrack: trackTitle,
            currentTrackNum: trackNumber ?? null,
            currentVolumeNum: volumeNumber ?? null,
            currentProviderTrackId: trackId ? String(trackId) : null,
            trackStatus: "error",
            statusMessage: cause,
          });
          console.warn(`[Organizer] Failed to import offered track ${trackId}: ${cause}`);
        }
      }

      onProgress?.({
        phase: "finalizing",
        currentFileNum: destFiles.length,
        totalFiles: totalImportableTracks,
        statusMessage: "Finalizing album metadata",
      });

      const artistDir = path.join(targetRoot, artistFolder);
      this.canonicalizeCaseOnDisk(artistDir, targetRoot);
      this.ensureDir(artistDir);

      const albumDirRelative = sampleRelativeTrackPath
        ? deriveAlbumDirRelativeFromTrackPath(trackTemplate, sampleRelativeTrackPath)
        : commonPathPrefix(renderedTrackDirs);
      const targetAlbumDir = path.join(targetRoot, artistFolder, albumDirRelative);
      this.canonicalizeCaseOnDisk(targetAlbumDir, targetRoot);
      this.ensureDir(targetAlbumDir);
      const artistPicPath = path.join(artistDir, metadataConfig.artist_picture_name || "folder.jpg");
      if (metadataConfig.save_artist_picture) {
        await this.relocateSingletonSidecar({
          artistId,
          expectedPath: artistPicPath,
          libraryRoot: targetRoot,
          fileType: "cover",
        });
        await saveArtistPictures({
          artistId, artistMbid: artistMbId || artistId, artistDir, libraryRoot: targetRoot, missingOnly: true,
        });
      }

      const albumCoverPath = path.join(targetAlbumDir, metadataConfig.album_cover_name || "cover.jpg");
      if (metadataConfig.save_album_cover) {
        await this.relocateSingletonSidecar({
          artistId,
          albumId: albumIds[0],
          expectedPath: albumCoverPath,
          libraryRoot: targetRoot,
          fileType: "cover",
          releaseMbid: jobReleaseMbid || canonicalContext?.releaseMbid || null,
          releaseGroupMbid: jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid || null,
        });
      }
      if (metadataConfig.save_album_cover) {
        try {
          await this.writeAlbumCover({
            releaseMbid: jobReleaseMbid,
            releaseGroupMbid: jobReleaseGroupMbid || album.mb_release_group_id || null,
            libraryRoot: targetRoot,
            outputPath: albumCoverPath,
          });
          if (fs.existsSync(albumCoverPath)) {
            await this.upsertLibraryFile({
              artistId,
              libraryId: raw.libraryId,
              albumId: albumIds[0],
              mediaId: null,
              filePath: albumCoverPath,
              libraryRoot: targetRoot,
              fileType: "cover",
              quality: null,
              namingTemplate: null,
              expectedPath: albumCoverPath,
              canonicalReleaseGroupMbid: jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid || null,
              canonicalReleaseMbid: jobReleaseMbid || canonicalContext?.releaseMbid || null,
            });
          }
        } catch (error) {
          console.warn(`[Organizer] Failed to materialize cached album cover for ${albumIds[0]}; import already complete:`, error);
        }
      }

      const storedVideoCover = String(canonicalAlbumForNaming?.videoCover || "").trim() || null;
      const albumVideoCover: AlbumVideoCoverRequest | undefined =
        metadataConfig.save_album_cover && (Boolean(storedVideoCover) || providerSupportsAlbumVideoCovers(streamingProviderId))
          ? {
            artistId,
            libraryId: raw.libraryId ?? null,
            albumId: albumIds[0],
            albumDir: targetAlbumDir,
            libraryRoot: targetRoot,
            storedVideoCover,
            provider: streamingProviderId,
            providerAlbumId: albumIds[0],
            releaseGroupMbid: jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid || album.mb_release_group_id || null,
            releaseMbid: jobReleaseMbid || canonicalContext?.releaseMbid || null,
          }
          : undefined;

      if (metadataConfig.save_nfo) {
        const artistNfoPath = path.join(artistDir, "artist.nfo");
        const albumNfoPath = path.join(targetAlbumDir, "album.nfo");
        try {
          await saveArtistNfoFile(artistId, artistNfoPath);
          await this.upsertLibraryFile({
            artistId,
            libraryId: raw.libraryId,
            albumId: null,
            mediaId: null,
            filePath: artistNfoPath,
            libraryRoot: targetRoot,
            fileType: "nfo",
            quality: null,
            namingTemplate: null,
            expectedPath: artistNfoPath,
          });
        } catch (error) {
          console.warn(`[Organizer] Failed to write artist NFO for ${artistId}:`, error);
        }

        try {
          await saveAlbumNfoFile(jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid || albumIds[0], albumNfoPath, {
            releaseGroupMbid: jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid,
            releaseMbid: jobReleaseMbid || canonicalContext?.releaseMbid,
            librarySlot: isSpatial ? "spatial" : "stereo",
            provider: streamingProviderId,
            providerAlbumId: albumIds[0],
          });
          await this.upsertLibraryFile({
            artistId,
            libraryId: raw.libraryId,
            albumId: albumIds[0],
            mediaId: null,
            filePath: albumNfoPath,
            libraryRoot: targetRoot,
            fileType: "nfo",
            quality: null,
            namingTemplate: null,
            expectedPath: albumNfoPath,
            canonicalReleaseGroupMbid: jobReleaseGroupMbid || canonicalContext?.releaseGroupMbid || null,
            canonicalReleaseMbid: jobReleaseMbid || canonicalContext?.releaseMbid || null,
          });
        } catch (error) {
          console.warn(`[Organizer] Failed to write album NFO for ${albumIds[0]}:`, error);
        }
      }

      // Album-bundled music videos: providers like Apple Music append videos
      // to the tracklist, staged as <providerId>.mp4 next to the audio files.
      const bundledVideoIds: string[] = [];
      const videoFiles = files.filter((file) => this.VIDEO_EXTENSIONS.has(path.extname(file).toLowerCase()));
      if (videoFiles.length > 0) {
        const matchedVideoIdsByFile = await this.matchAlbumFilesToTracks(providerId, videoFiles, canonicalContext);
        for (const [srcFile, bundledTrackId] of matchedVideoIdsByFile) {
          try {
            const imported = await this.importAlbumBundledVideoFile({
              src: srcFile,
              provider: canonicalContext?.provider || String(raw.provider || getDefaultStreamingSource()),
              providerTrackId: bundledTrackId,
              artistId,
              artistName: resolvedArtistName,
              artistMbId: artistMbId || null,
              artistFolder,
              artistGenres: artistContext.artistGenre ?? null,
              releaseGroupMbid: canonicalContext?.releaseGroupMbid || album.mb_release_group_id || null,
              videoRoot,
            });
            if (imported) {
              bundledVideoIds.push(bundledTrackId);
            } else {
              console.warn(`[Organizer] Bundled file ${srcFile} matched provider id ${bundledTrackId} but has no video track row; skipping.`);
            }
          } catch (error) {
            console.warn(`[Organizer] Failed to import bundled video ${bundledTrackId} for album ${providerId}:`, error);
          }
        }
      }

      let expectedTracks = 0;
      try {
        expectedTracks = countReleaseTracks(streamingProviderId, albumIds);
      } catch (error) {
        console.warn("[Organizer] Failed to query expected track count from ProviderItems:", error);
      }

      if (importedStereoTrackFileIds.length > 0) {
        try {
          const { RenameTrackFileService } = await import("./rename-track-file-service.js");
          await RenameTrackFileService.relocateRelatedInlineVideosForImportedAudio(importedStereoTrackFileIds);
        } catch (error) {
          console.warn(`[Organizer] Failed to relocate related inline videos after album import:`, error);
        }
      }

      return {
        type: "album",
        providerId,
        processedTrackIds: [...destFiles.map((file) => file.trackId), ...bundledVideoIds],
        trackGaps,
        totalTracksInStaging: files.length,
        expectedTracks,
        importedTrackFileIds,
        albumVideoCover,
      };
    }

    if (type === "track") {
      const allFiles = this.findFilesRecursively(downloadPath);
      const src =
        allFiles.find(f => path.basename(f, path.extname(f)) === providerId) ||
        (allFiles.length === 1 ? allFiles[0] : null) ||
        allFiles.find(f => path.basename(f).includes(providerId));
      if (!src) {
        throw new Error(`[Organizer] Could not locate downloaded file for track ${providerId} in ${downloadPath}`);
      }

      const trackData = await this.fetchProviderTrack(providerId, streamingProviderId);
      onProgress?.({
        phase: "importing",
        currentFileNum: 0,
        totalFiles: 1,
        currentTrack: trackData?.title,
        statusMessage: "Importing downloaded track",
      });
      // Prefer live catalog album id, then the stored ProviderItems linkage
      // (YouTube/Apple singles often omit album on the track payload).
      let albumId = trackData?.album_id ? String(trackData.album_id) : null;
      if (!albumId) {
        // The release this download belongs to: the plan's selected source when
        // the plans agree, else a single unambiguous membership. Never a guess.
        const linked = db.prepare(`
          SELECT ${PROVIDER_RESOLVED_ALBUM_ID_SQL} AS album_id
          FROM ProviderItems pi
          WHERE pi.provider = ?
            AND pi.entity_type = 'track'
            AND pi.provider_id = CAST(? AS TEXT)
          ORDER BY pi.updated_at DESC
          LIMIT 1
        `).get(streamingProviderId, providerId) as { album_id?: string | null } | undefined;
        albumId = linked?.album_id ? String(linked.album_id) : null;
      }
      if (!albumId) throw new Error(`Track ${providerId} missing album_id`);

      // Ensure album + tracks in DB for naming and to locate track metadata.
      // Enrichment, not a precondition: the file is downloaded either way, and
      // a provider 404 must not turn a completed download into a lost one.
      const { RefreshAlbumService } = await import("../music/refresh-album-service.js");
      try {
        await RefreshAlbumService.refreshMetadata(albumId, { provider: streamingProviderId });
      } catch (error) {
        console.warn(
          `[Organizer] Album metadata refresh failed for ${streamingProviderId}:${albumId}; `
          + "filing the downloaded track with the metadata already on record:",
          error,
        );
      }

      const jobReleaseGroupMbid = String(raw.releaseGroupMbid || "").trim() || null;
      const jobCanonicalTrackMbid = String(raw.canonicalTrackMbid || "").trim() || null;
      const jobReleaseMbid = String(raw.releaseMbid || "").trim()
        || (jobCanonicalTrackMbid && db.prepare("SELECT release_mbid FROM Tracks WHERE mbid = ?").pluck().get(jobCanonicalTrackMbid) as string | undefined)
        || null;

      // The job names the edition its track is for; the service may deliver that
      // recording from another of its albums, a single for example. Without a
      // named edition, every accepted match must agree on the group: a provider
      // release can match several editions; never pick one with ORDER BY LIMIT 1.
      const album = db.prepare(`
        SELECT
          CASE WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(canonical_artist.mbid) END AS artist_id,
          CASE WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(release_group.mbid) END AS mb_release_group_id,
          CASE WHEN COUNT(DISTINCT canonical_release.mbid) = 1 THEN MAX(canonical_release.mbid) END AS mbid,
          NULL AS quality,
          CASE WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(NULLIF(TRIM(release_group.title), '')) END AS title,
          CASE WHEN COUNT(DISTINCT canonical_release.mbid) = 1
            THEN MAX(canonical_release.date)
            ELSE MAX(release_group.first_release_date)
          END AS release_date,
          CASE WHEN COUNT(DISTINCT canonical_release.mbid) = 1 THEN MAX(canonical_release.media_count) END AS num_volumes,
          CASE WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(release_group.primary_type) END AS type,
          CASE WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(release_group.primary_type) END AS mb_primary
        FROM AlbumEditions canonical_release
        JOIN Albums release_group ON release_group.id = canonical_release.release_group_id
        LEFT JOIN ArtistMetadata canonical_artist
          ON canonical_artist.id = release_group.artist_metadata_id
        WHERE (? IS NULL OR release_group.mbid = ?)
          AND canonical_release.id IN (
            SELECT id FROM AlbumEditions WHERE mbid = ?
            UNION ALL
            SELECT release_match.edition_id
            FROM ProviderItems pi
            JOIN ProviderEditionMatches release_match
              ON release_match.provider_edition_item_id = pi.id
             AND release_match.match_state = 'accepted'
            WHERE ? IS NULL
              AND pi.provider = ?
              AND pi.entity_type = 'release'
              AND pi.provider_id = CAST(? AS TEXT)
          )
        HAVING COUNT(DISTINCT release_group.mbid) = 1
      `).get(
        jobReleaseGroupMbid,
        jobReleaseGroupMbid,
        jobReleaseMbid,
        jobReleaseMbid,
        streamingProviderId,
        albumId,
      ) as any;
      if (!album?.mb_release_group_id) {
        throw new Error(`Album ${albumId} has no unique canonical release group`);
      }

      // Catalog-first: resolve title/position via the Tracks table on the
      // best-known release (job-supplied release mbid, else the album's own).
      // Never use match_evidence or live provider-native disc/track numbers.
      const trackPositionReleaseMbid = album.mbid || null;
      // Release-track identity comes from the accepted typed track match, scoped
      // to the release this download targets. Title/position are canonical; the
      // provider row supplies only its own version/explicit facts.
      const trackRow = db.prepare(`
        SELECT
          pi.provider_id AS id,
          ${PROVIDER_RESOLVED_ALBUM_ID_SQL} AS album_id,
          NULL AS quality,
          CASE WHEN COUNT(DISTINCT t.title) = 1 THEN MAX(NULLIF(TRIM(t.title), '')) END AS title,
          MAX(pi.version) AS version,
          MAX(pi.explicit) AS explicit,
          CASE WHEN COUNT(DISTINCT t.mbid) = 1 THEN MAX(t.mbid) END AS mbid,
          CASE WHEN COUNT(DISTINCT canonical_artist.mbid) = 1 THEN MAX(canonical_artist.mbid) END AS artist_id,
          CASE WHEN COUNT(DISTINCT t.position) = 1 THEN MAX(t.position) END AS track_number,
          CASE WHEN COUNT(DISTINCT t.medium_position) = 1 THEN MAX(t.medium_position) END AS volume_number
        FROM ProviderItems pi
        LEFT JOIN ProviderEditionMembers member ON member.member_item_id = pi.id
        LEFT JOIN ProviderTrackMatches track_match
          ON track_match.provider_edition_member_id = member.id
         AND track_match.match_state = 'accepted'
        LEFT JOIN Tracks t
          ON t.id = track_match.track_id
         AND (? IS NULL OR t.release_mbid = ?)
        LEFT JOIN Recordings canonical_recording ON canonical_recording.id = track_match.recording_id
        LEFT JOIN ArtistMetadata canonical_artist
          ON canonical_artist.id = canonical_recording.artist_metadata_id
        WHERE pi.provider = ?
          AND pi.entity_type = 'track'
          AND pi.provider_id = CAST(? AS TEXT)
      `).get(trackPositionReleaseMbid, trackPositionReleaseMbid, streamingProviderId, providerId) as any;
      if (!trackRow) throw new Error(`Track ${providerId} offer not found in ProviderItems after scan`);

      const artistContext = this.resolveCanonicalArtistForAlbum(album, jobReleaseGroupMbid);
      const artistId = artistContext.artistId;
      const artistMbId = artistContext.artistMbId;
      const resolvedArtistName = artistContext.artistName || "Unknown Artist";
      const naming = getNamingConfig();

      let fallbackSlot: "stereo" | "spatial" | null = null;
      if (!requestedTarget?.slot && !raw.slot) {
        const existingFile = db.prepare(`
          SELECT library_slot
          FROM TrackFiles
          WHERE file_type = 'track'
            AND (
              (provider = ? AND provider_entity_type = 'track' AND provider_id = CAST(? AS TEXT))
              OR (? IS NOT NULL AND canonical_track_mbid = ?)
              OR (? IS NOT NULL AND canonical_recording_mbid = ?)
            )
          ORDER BY
            CASE WHEN provider = ? AND provider_id = CAST(? AS TEXT) THEN 0 ELSE 1 END,
            id DESC
          LIMIT 1
        `).get(
          streamingProviderId,
          providerId,
          trackRow?.mbid || null,
          trackRow?.mbid || null,
          raw.canonicalRecordingMbid || null,
          raw.canonicalRecordingMbid || null,
          streamingProviderId,
          providerId,
        ) as { library_slot?: string | null } | undefined;

        const candidateSlot = String(existingFile?.library_slot || "").trim().toLowerCase();
        if (candidateSlot === "stereo" || candidateSlot === "spatial") {
          fallbackSlot = candidateSlot;
        } else if (albumId) {
          const canonicalContext = this.resolveCanonicalAlbumImportContext(raw, albumId);
          if (canonicalContext?.slot === "stereo" || canonicalContext?.slot === "spatial") {
            fallbackSlot = canonicalContext.slot;
          }
        }
      }

      const requestedSlot = requestedTarget?.slot || raw.slot || fallbackSlot;
      if (requestedSlot !== "stereo" && requestedSlot !== "spatial") {
        throw new Error("Audio import requires an explicit stereo or spatial destination");
      }
      const isSpatial = requestedSlot === "spatial";
      const targetRoot = requestedTarget?.rootPath || (isSpatial ? spatialRoot : musicRoot);
      const artistFolder = resolveArtistFolderForImport({
        artistId,
        artistName: resolvedArtistName,
        artistMbId,
        existingPath: artistContext.artistPath || null,
      }, targetRoot);

      const jobCanonicalRecordingMbid = String(raw.canonicalRecordingMbid || "").trim() || null;
      const jobSlot = String(raw.slot || requestedSlot || "").trim() || null;
      const jobTrackNumber = Number(raw.trackNumber || 0) > 0 ? Number(raw.trackNumber) : null;
      const jobVolumeNumber = Number(raw.volumeNumber || 0) > 0 ? Number(raw.volumeNumber) : null;

      const identityInput = {
        artistId,
        albumId,
        mediaId: providerId,
        fileType: "track" as const,
        quality: trackRow.quality || album.quality,
        libraryRoot: targetRoot,
        provider: streamingProviderId,
        providerEntityType: "track" as const,
        providerId,
        librarySlot: jobSlot,
        canonicalReleaseGroupMbid: jobReleaseGroupMbid,
        canonicalReleaseMbid: jobReleaseMbid,
        canonicalTrackMbid: jobCanonicalTrackMbid,
        canonicalRecordingMbid: jobCanonicalRecordingMbid,
      };

      const ext = path.extname(src);
      const canonicalPosition = resolveCanonicalTrackPosition(identityInput);
      const canonicalIdentity = resolveLibraryFileIdentity(identityInput);
      const canonicalAlbum = getCanonicalAlbumMetadata({
        canonicalReleaseGroupMbid: canonicalIdentity.canonicalReleaseGroupMbid,
        canonicalReleaseMbid: canonicalIdentity.canonicalReleaseMbid,
      });
      // Hybrid DownloadTrack jobs carry monitored composite positions; prefer
      // those and Tracks-table lookup. Never fall back to live provider-native
      // album numbering (trackData.track_number) — that mis-numbers Softly/etc.
      const trackTitle = canonicalPosition?.title
        || trackRow.title
        || path.basename(src, ext);
      const trackNumber = canonicalPosition?.trackNumber
        ?? jobTrackNumber
        ?? (Number(trackRow.track_number || 0) > 0 ? Number(trackRow.track_number) : 0);
      const volumeNumber = canonicalPosition?.volumeNumber
        ?? jobVolumeNumber
        ?? (Number(trackRow.volume_number || 0) > 0 ? Number(trackRow.volume_number) : 1);
      const trackArtistId = String(trackRow.artist_id || artistId);
      const trackArtist = db.prepare("SELECT name, mbid FROM ArtistMetadata WHERE id = ?").get(trackArtistId) as any;
      const resolvedTrackArtistName = (trackArtist?.name as string | undefined) || resolvedArtistName;
      const trackArtistMbId = trackArtist?.mbid ? String(trackArtist.mbid) : artistMbId;

      const trackTemplate = Number(canonicalAlbum?.volumeCount || album.num_volumes || 1) > 1
        ? naming.album_track_path_multi
        : naming.album_track_path_single;
      const trackNamingTemplate = path.join(artistFolder, trackTemplate);
      const metrics = await parseAudioFile(src);
      await this.refuseOtherMusic({ ...canonicalIdentity, duration: metrics.duration });
      const derivedQuality = deriveQuality(ext, metrics);
        if (!metrics.codec || derivedQuality === "UNKNOWN" || isSpatialAudioQuality(derivedQuality) !== isSpatial) {
          throw new Error("Probed audio does not match the requested library slot");
        }

      const trackIdentity = resolveLibraryFileIdentity({
        ...identityInput,
        quality: derivedQuality,
      });
      // Prefer the hybrid/monitored release-group as the library album key so
      // covers, history, and folder identity follow the composite, not Pompeii etc.
      const libraryAlbumId = trackIdentity.canonicalReleaseGroupMbid || albumId;

      const renderedTrackPath = renderRelativePath(trackTemplate, {
        originalFileName: path.parse(src).name,
        originalTitle: path.parse(src).name,
        ...getCanonicalMediumNaming(trackIdentity.canonicalReleaseMbid, volumeNumber),
        artistName: resolvedArtistName,
        artistId,
        artistMbId,
        artistGenre: artistContext.artistGenre,
        albumTitle: canonicalAlbum?.title || "Unknown Album",
        albumId: libraryAlbumId,
        albumType: canonicalAlbum?.albumType || album.type || album.mb_primary || null,
        albumMbId: canonicalAlbum?.albumMbid || trackIdentity.canonicalReleaseMbid || album.mbid || null,
        releaseGroupMbId: canonicalAlbum?.releaseGroupMbid || album.mbid || null,
        albumDisambiguation: canonicalAlbum?.disambiguation || null,
        editionTitle: canonicalAlbum?.editionTitle || canonicalAlbum?.title || "Unknown Album",
        editionDisambiguation: canonicalAlbum?.editionDisambiguation || null,
        editionMbId: canonicalAlbum?.editionMbid || trackIdentity.canonicalReleaseMbid || null,
        releaseMbId: canonicalAlbum?.editionMbid || trackIdentity.canonicalReleaseMbid || null,
        albumGenre: firstGenre(canonicalAlbum?.genres),
        albumYear: getReleaseYear(canonicalAlbum?.albumReleaseDate || album.release_date),
        editionYear: getReleaseYear(canonicalAlbum?.editionReleaseDate || canonicalAlbum?.releaseDate),
        releaseYear: getReleaseYear(canonicalAlbum?.releaseDate || album.release_date),
        trackTitle,
        trackId: providerId,
        trackMbId: trackIdentity.canonicalTrackMbid || trackRow.mbid || null,
        trackArtistName: resolvedTrackArtistName,
        trackArtistMbId,
        trackNumber,
        volumeNumber,
        explicit: trackRow.explicit === 1,
        provider: streamingProviderId || trackIdentity.provider || getDefaultStreamingSource(),
        quality: derivedQuality,
        codec: metrics.codec || null,
        bitrate: metrics.bitrate || null,
        sampleRate: metrics.sampleRate || null,
        bitDepth: metrics.bitDepth || null,
        channels: metrics.channels || null,
      });
      const relativeTrackPath = renderAudioRelativePathForLibrary({
        relativePath: renderedTrackPath,
        quality: derivedQuality,
        musicRoot,
        spatialRoot,
      });

      const dest = path.join(targetRoot, artistFolder, joinCappedFileName(relativeTrackPath, ext));
      const replacement = {
        trackMbid: trackIdentity.canonicalTrackMbid,
        releaseMbid: trackIdentity.canonicalReleaseMbid,
        mediumPosition: volumeNumber,
        position: trackNumber,
        librarySlot: trackIdentity.librarySlot,
        newFilePath: dest,
      };
      await this.refuseLesserCopy(replacement, metrics);
      const previousReleaseTracks = this.previousReleaseTrackFiles(replacement);
      const stagedFinalization = await this.finalizeStagedAudioBatch({
        downloadPath,
        targetRoot,
        libraryId: raw.libraryId ?? null,
        artistId,
        artistMbid: trackIdentity.canonicalArtistMbid || artistMbId || null,
        releaseMbid: trackIdentity.canonicalReleaseMbid || null,
        releaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid || album.mb_release_group_id || null,
        tracks: [{
          srcFile: src,
          destFile: dest,
          librarySlot: trackIdentity.librarySlot ?? (isSpatial ? "spatial" : "stereo"),
          quality: derivedQuality,
          codec: metrics.codec || null,
          channels: metrics.channels || null,
          provider: trackIdentity.provider ?? null,
          providerEntityType: trackIdentity.providerEntityType ?? "track",
          providerId: trackIdentity.providerId ?? providerId,
          canonicalReleaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid ?? null,
          canonicalReleaseMbid: trackIdentity.canonicalReleaseMbid ?? null,
          canonicalTrackMbid: trackIdentity.canonicalTrackMbid ?? null,
          canonicalRecordingMbid: trackIdentity.canonicalRecordingMbid ?? null,
        }],
      });
      const stagedReplayGain = stagedFinalization.replayGainByPath.get(src) ?? null;
      const stagedTagResult = stagedFinalization.tagResults.get(src) ?? null;
      const fileHash = await computeFileSha256(src);
      const repackedFlac = raw.repackedFlacTrackKeys?.has(String(providerId)) === true ? 1 : null;

      let importedTrackFileId: number | null = null;
      await this.holdImportFolders([
        src,
        dest,
        ...previousReleaseTracks.map((row) => row.resolvedPath),
      ], async () => {
      await this.moveFileCrossDevice(src, dest);

      for (const lyricExtension of LYRIC_SIDECAR_EXTENSIONS) {
        const srcLyricFile = src.replace(new RegExp(`\\${ext}$`, "i"), lyricExtension);
        const destLyricFile = dest.replace(new RegExp(`\\${ext}$`, "i"), lyricExtension);
        if (fs.existsSync(srcLyricFile)) {
          await this.moveFileCrossDevice(srcLyricFile, destLyricFile);
        }
      }

      const fileFingerprint: string | null = null;
      const { retiredReleaseTracks, removedSiblings } = await withHddIoPermit(
        this.importDiskMeta(),
        async () => ({
          retiredReleaseTracks: unlinkRetiredLibraryFiles(previousReleaseTracks, dest, "track"),
          removedSiblings: this.unlinkSiblingMediaVariants(dest),
        }),
      );
      // Batch all per-track DB writes in a single transaction.
      const mediaWriteParams = {
        artistId,
        libraryId: raw.libraryId,
        albumId: libraryAlbumId,
        mediaId: providerId,
        filePath: dest,
        fileHash,
        managedTagFingerprint: stagedTagResult?.managedTagFingerprint ?? null,
        replaygainTrackGain: stagedReplayGain?.trackGain ?? null,
        replaygainTrackPeak: stagedReplayGain?.trackPeak ?? null,
        replaygainAlbumGain: stagedReplayGain?.albumGain ?? null,
        replaygainAlbumPeak: stagedReplayGain?.albumPeak ?? null,
        flacLevel8Checked: repackedFlac,
        libraryRoot: targetRoot,
        fileType: "track" as const,
        quality: derivedQuality,
        namingTemplate: trackNamingTemplate,
        expectedPath: dest,
        bitDepth: metrics.bitDepth,
        sampleRate: metrics.sampleRate,
        bitrate: metrics.bitrate,
        codec: metrics.codec,
        channels: metrics.channels,
        duration: metrics.duration,
        provider: trackIdentity.provider,
        providerEntityType: trackIdentity.providerEntityType,
        providerId: trackIdentity.providerId,
        librarySlot: trackIdentity.librarySlot,
        canonicalArtistMbid: trackIdentity.canonicalArtistMbid,
        canonicalReleaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid,
        canonicalReleaseMbid: trackIdentity.canonicalReleaseMbid,
        canonicalTrackMbid: trackIdentity.canonicalTrackMbid,
        canonicalRecordingMbid: trackIdentity.canonicalRecordingMbid,
        fingerprint: fileFingerprint,
      };
      const prepared = await this.prepareMediaFileWrite(mediaWriteParams);
      await withSqliteWriteGate(() => db.transaction(() => {
        const libraryFileId = this.persistLibraryFile({
          ...mediaWriteParams,
          ...prepared,
        });
        importedTrackFileId = libraryFileId;

        try {
          recordHistoryEvent({
            artistId,
            albumId: libraryAlbumId,
            mediaId: providerId,
            libraryFileId,
            eventType: HISTORY_EVENT_TYPES.TrackFileImported,
            quality: derivedQuality,
            sourceTitle: trackTitle,
            data: {
              importedPath: dest,
            },
          });
        } catch (historyError) {
          console.warn(`[Organizer] Failed to record track import history for ${providerId}:`, historyError);
        }

        // Same release track only. A shared provider id or recording must not
        // retire another album's file.
        forgetRetiredLibraryFileRows(retiredReleaseTracks, dest, "track");
        this.forgetSiblingMediaVariantRows(removedSiblings, dest, "track");
      })(), "import:media-commit");
      });

      if (metadataConfig.save_lyrics) {
        try {
          const lyricPath = await this.relocateLinkedSidecar({
            artistId,
            albumId: libraryAlbumId,
            mediaId: providerId,
            mediaPath: dest,
            libraryRoot: targetRoot,
            fileType: "lyrics",
            quality: trackRow?.quality || album.quality,
          });
          // See the album path above: imports only relocate sidecars already
          // delivered with the media. Network metadata enrichment is handled
          // by the library-metadata backfill so a slow/missing lyric cannot block the
          // download queue.
          if (fs.existsSync(lyricPath)) {
            await this.upsertLibraryFile({
              artistId,
              libraryId: raw.libraryId,
              albumId: libraryAlbumId,
              mediaId: providerId,
              trackFileId: importedTrackFileId,
              filePath: lyricPath,
              libraryRoot: targetRoot,
              fileType: "lyrics",
              quality: trackRow?.quality || album.quality,
              namingTemplate: null,
              expectedPath: lyricPath,
              provider: trackIdentity.provider,
              providerEntityType: "track",
              providerId,
              librarySlot: trackIdentity.librarySlot,
              canonicalArtistMbid: trackIdentity.canonicalArtistMbid,
              canonicalReleaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid,
              canonicalReleaseMbid: trackIdentity.canonicalReleaseMbid,
              canonicalTrackMbid: trackIdentity.canonicalTrackMbid,
              canonicalRecordingMbid: trackIdentity.canonicalRecordingMbid,
            });
          }
        } catch (error) {
          console.warn(`[Organizer] Failed to save or track lyrics for ${providerId}:`, error);
        }
      }

      // Extras (cover, artist picture, NFO) - ensure they exist when downloading individual tracks.
      const artistDir = path.join(targetRoot, artistFolder);
      this.canonicalizeCaseOnDisk(artistDir, targetRoot);
      this.ensureDir(artistDir);
      const artistPicPath = path.join(artistDir, metadataConfig.artist_picture_name || "folder.jpg");
      if (metadataConfig.save_artist_picture) {
        await this.relocateSingletonSidecar({
          artistId,
          expectedPath: artistPicPath,
          libraryRoot: targetRoot,
          fileType: "cover",
        });
        await saveArtistPictures({
          artistId, artistMbid: artistMbId || artistId, artistDir, libraryRoot: targetRoot, missingOnly: true,
        });
      }

      const albumDirRelative = deriveAlbumDirRelativeFromTrackPath(trackTemplate, relativeTrackPath);
      const targetAlbumDir = path.join(targetRoot, artistFolder, albumDirRelative);
      this.canonicalizeCaseOnDisk(targetAlbumDir, targetRoot);
      this.ensureDir(targetAlbumDir);

      const albumCoverPath = path.join(targetAlbumDir, metadataConfig.album_cover_name || "cover.jpg");
      if (metadataConfig.save_album_cover) {
        await this.relocateSingletonSidecar({
          artistId,
          albumId: libraryAlbumId,
          expectedPath: albumCoverPath,
          libraryRoot: targetRoot,
          fileType: "cover",
          releaseMbid: trackIdentity.canonicalReleaseMbid || null,
          releaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid || null,
        });
      }
      if (metadataConfig.save_album_cover) {
        try {
          await this.writeAlbumCover({
            releaseMbid: trackIdentity.canonicalReleaseMbid || null,
            releaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid || null,
            libraryRoot: targetRoot,
            outputPath: albumCoverPath,
          });
        } catch (error) {
          console.warn(`[Organizer] Failed to save the album cover for ${providerId}; the import goes on:`, error);
        }
        if (fs.existsSync(albumCoverPath)) {
          await this.upsertLibraryFile({
            artistId,
            libraryId: raw.libraryId,
            albumId: libraryAlbumId,
            mediaId: null,
            filePath: albumCoverPath,
            libraryRoot: targetRoot,
            fileType: "cover",
            quality: null,
            namingTemplate: null,
            expectedPath: albumCoverPath,
            canonicalReleaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid || null,
            canonicalReleaseMbid: trackIdentity.canonicalReleaseMbid || null,
          });
        }
      }

      const storedVideoCover = String(canonicalAlbum?.videoCover || "").trim() || null;
      const albumVideoCover: AlbumVideoCoverRequest | undefined =
        metadataConfig.save_album_cover && (Boolean(storedVideoCover) || providerSupportsAlbumVideoCovers(streamingProviderId))
          ? {
            artistId,
            libraryId: raw.libraryId ?? null,
            albumId: libraryAlbumId,
            albumDir: targetAlbumDir,
            libraryRoot: targetRoot,
            storedVideoCover,
            provider: streamingProviderId,
            providerAlbumId: albumId,
            releaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid || album.mb_release_group_id || null,
            releaseMbid: trackIdentity.canonicalReleaseMbid || null,
          }
          : undefined;

      if (metadataConfig.save_nfo) {
        const artistNfoPath = path.join(artistDir, "artist.nfo");
        const albumNfoPath = path.join(targetAlbumDir, "album.nfo");
        try {
          await saveArtistNfoFile(artistId, artistNfoPath);
          await this.upsertLibraryFile({
            artistId,
            libraryId: raw.libraryId,
            albumId: null,
            mediaId: null,
            filePath: artistNfoPath,
            libraryRoot: targetRoot,
            fileType: "nfo",
            quality: null,
            namingTemplate: null,
            expectedPath: artistNfoPath,
          });
        } catch (error) {
          console.warn(`[Organizer] Failed to write artist NFO for ${artistId}:`, error);
        }

        try {
          await saveAlbumNfoFile(trackIdentity.canonicalReleaseGroupMbid || libraryAlbumId, albumNfoPath, {
            releaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid,
            releaseMbid: trackIdentity.canonicalReleaseMbid,
            librarySlot: trackIdentity.librarySlot,
            provider: streamingProviderId,
            providerAlbumId: albumId,
          });
          await this.upsertLibraryFile({
            artistId,
            libraryId: raw.libraryId,
            albumId: libraryAlbumId,
            mediaId: null,
            filePath: albumNfoPath,
            libraryRoot: targetRoot,
            fileType: "nfo",
            quality: null,
            namingTemplate: null,
            expectedPath: albumNfoPath,
            canonicalReleaseGroupMbid: trackIdentity.canonicalReleaseGroupMbid || null,
            canonicalReleaseMbid: trackIdentity.canonicalReleaseMbid || null,
          });
        } catch (error) {
          console.warn(`[Organizer] Failed to write album NFO for ${libraryAlbumId}:`, error);
        }
      }

      onProgress?.({
        phase: "finalizing",
        currentFileNum: 1,
        totalFiles: 1,
        currentTrack: trackTitle,
        statusMessage: `Finalizing ${trackTitle}`,
      });

      if (
        importedTrackFileId != null
        && (trackIdentity.librarySlot ?? (isSpatial ? "spatial" : "stereo")) === "stereo"
      ) {
        try {
          const { RenameTrackFileService } = await import("./rename-track-file-service.js");
          await RenameTrackFileService.relocateRelatedInlineVideosForImportedAudio([importedTrackFileId]);
        } catch (error) {
          console.warn(`[Organizer] Failed to relocate related inline videos after track import:`, error);
        }
      }

      // Return result for track
      return {
        type: "track",
        providerId,
        processedTrackIds: [providerId],
        totalTracksInStaging: 1,
        importedTrackFileIds: importedTrackFileId != null
          ? { [String(providerId)]: importedTrackFileId }
          : {},

        albumVideoCover,
      };
    }

    if (type === "video") {
      const allFiles = this.findFilesRecursively(downloadPath);
      const src =
        allFiles.find(f => path.basename(f, path.extname(f)) === providerId) ||
        (allFiles.length === 1 ? allFiles[0] : null) ||
        allFiles.find(f => path.basename(f).includes(providerId));
      if (!src) {
        if (allFiles.length === 0) {
          throw new Error(`Download failed: No files were downloaded. The video might be unavailable or DRM protected.`);
        }
        throw new Error(`Download failed: Could not locate video file in downloaded files.`);
      }

      // Ensure the video is in the canonical graph: a Recordings(is_video=1) row +
      // a ProviderItems video offer, via RefreshVideoService — no legacy ProviderMedia.
      const videoData = await this.fetchProviderVideo(providerId, streamingProviderId);
      const videoProvider = streamingProviderId;

      // Prefer a real provider title over an empty/placeholder payload so
      // filenames never stick on "Unknown Video" when the download source
      // (or a peer ProviderItems row) already knows the name.
      const resolvedVideoTitle = resolveOrganizeVideoTitle(videoProvider, providerId, videoData);
      if (videoData && resolvedVideoTitle !== "Unknown Video") {
        videoData.title = resolvedVideoTitle;
      }

      // Try to find the canonical local artist id via the DB
      let canonicalArtistId = resolveCanonicalVideoArtistId(videoProvider, providerId);

      // A new provider video may not have a VideoMatch until it is upserted
      // below. In that case its exact provider-artist identity may establish
      // the canonical managed artist, but only when every accepted typed match
      // agrees. A provider id alone is never canonical identity.
      const providerArtistId = String(videoData?.artist?.providerId || videoData?.artist?.id || videoData?.artist_id || "");

      if (!canonicalArtistId && providerArtistId) {
        const artistMatch = db.prepare(`
          SELECT CASE
            WHEN COUNT(DISTINCT managed_artist.id) = 1
            THEN CAST(MAX(managed_artist.id) AS TEXT)
          END AS artist_id
          FROM ProviderItems provider_artist
          JOIN ProviderArtistMatches artist_match
            ON artist_match.provider_artist_item_id = provider_artist.id
           AND artist_match.match_state = 'accepted'
          JOIN ArtistMetadata canonical_artist
            ON canonical_artist.id = artist_match.artist_id
          JOIN ArtistMetadata managed_artist
            ON managed_artist.mbid = canonical_artist.mbid
          WHERE provider_artist.provider = ?
            AND provider_artist.entity_type = 'artist'
            AND provider_artist.provider_id = CAST(? AS TEXT)
        `).get(videoProvider, providerArtistId) as { artist_id?: string | null } | undefined;
        if (artistMatch?.artist_id) {
          canonicalArtistId = artistMatch.artist_id;
        }
      }

      if (!canonicalArtistId) {
        throw new Error(`[Organizer] Video ${providerId} missing valid artist_id connection`);
      }

      const resolvedVideoArtistId = canonicalArtistId;

      const { RefreshVideoService } = await import("../music/refresh-video-service.js");
      await RefreshVideoService.upsertArtistVideosInBatches(resolvedVideoArtistId, [{
        ...videoData,
        provider_id: providerId,
        provider: videoProvider,
      }]);

      const catalogVideo = lookupCatalogVideoAfterUpsert(videoProvider, providerId);

      const video: any = {
        id: providerId,
        artist_id: resolvedVideoArtistId,
        album_id: videoData?.album?.providerId || videoData?.album_id || null,
        title: catalogVideo?.title || resolvedVideoTitle,
        video_variant: catalogVideo?.video_variant || null,
        explicit: videoData.explicit ? 1 : 0,
        quality: videoData.quality || null,
      };

      onProgress?.({
        phase: "importing",
        currentFileNum: 0,
        totalFiles: 1,
        currentTrack: video.title,
        statusMessage: "Importing downloaded video",
      });

      const artistId = String(video.artist_id);
      const existingArtist = db.prepare(`
        SELECT
          a.name,
          a.mbid,
          a.genres,
          (
            SELECT membership.path
            FROM LibraryArtists membership
            JOIN Libraries library
              ON library.id = membership.library_id
             AND library.enabled = 1
            WHERE membership.artist_metadata_id = a.id
            ORDER BY library.id
            LIMIT 1
          ) AS path
        FROM ArtistMetadata a
        WHERE a.id = ? OR a.mbid = ?
      `).get(artistId, artistId) as any;
      let artistName = existingArtist?.name as string | undefined;
      const artistMbId = existingArtist?.mbid ? String(existingArtist.mbid) : "";
      let artistPath = String(existingArtist?.path || "").trim();
      if (!artistName) {
        const remoteArtist = await this.fetchProviderArtist(artistId, streamingProviderId);
        const fetchedArtistName = remoteArtist.name || "Unknown Artist";
        artistName = fetchedArtistName;
        artistPath = resolveArtistFolderForPersistence({
          artistId,
          artistName: fetchedArtistName,
          artistMbId: artistMbId || null,
        });
        await withSqliteWriteGate(() => db.prepare(`
          INSERT INTO ArtistMetadata (mbid, name, picture)
          VALUES (?, ?, ?)
          ON CONFLICT(mbid) DO UPDATE SET
            picture = COALESCE(ArtistMetadata.picture, excluded.picture),
            name = COALESCE(NULLIF(TRIM(ArtistMetadata.name), ''), excluded.name)
        `).run(artistId, artistName, remoteArtist.picture || null), "import:sidecar-facts");
      }
      this.refreshArtistPathFromTemplateIfNeeded(artistId);
      artistPath = String((db.prepare(`
        SELECT membership.path AS path
        FROM ArtistMetadata metadata
        LEFT JOIN LibraryArtists membership ON membership.artist_metadata_id = metadata.id
        WHERE metadata.id = ? OR metadata.mbid = ?
        ORDER BY membership.library_id
        LIMIT 1
      `).get(artistId, artistId) as { path?: string | null } | undefined)?.path || "").trim();

      const resolvedArtistName = artistName || "Unknown Artist";
      const naming = getNamingConfig();
      const videoRoot = Config.getVideoPath();
      const artistFolder = resolveArtistFolderForImport({
        artistId,
        artistName: resolvedArtistName,
        artistMbId,
        existingPath: artistPath || null,
      }, videoRoot || Config.getMusicPath());
      const videoNamingTemplate = path.join(artistFolder, naming.video_file);

      const sourceMetrics = await parseAudioFile(src);
      const sourceVideoQuality = deriveVideoQuality(sourceMetrics) ?? video.quality ?? null;
      const separatedDestName = joinCappedFileName(renderFileStem(naming.video_file, {
        provider: videoProvider,
        artistName: resolvedArtistName,
        artistId,
        artistMbId,
        artistGenre: firstGenre(existingArtist?.genres),
        trackId: providerId,
        videoId: providerId,
        videoTitle: video.title,
        videoType: resolveVideoTypeSuffix(video.title, video.video_variant),
        explicit: video.explicit === 1,
        quality: sourceVideoQuality,
        codec: sourceMetrics.codec || null,
        bitrate: sourceMetrics.bitrate || null,
        sampleRate: sourceMetrics.sampleRate || null,
        bitDepth: sourceMetrics.bitDepth || null,
        channels: sourceMetrics.channels || null,
      }), ".mp4");
      const separatedDest = path.join(videoRoot, artistFolder, separatedDestName);
      const artistMetadataId = resolveArtistMetadataId(artistId);
      if (artistMetadataId == null) {
        throw new Error(`[Organizer] Cannot resolve ArtistMetadata identity for ${artistId}`);
      }
      const inlineExpected = LibraryFilesService.computeExpectedPath({
        id: -1,
        artist_metadata_id: artistMetadataId,
        album_id: video.album_id ? String(video.album_id) : null,
        media_id: providerId,
        file_path: separatedDest,
        relative_path: path.relative(videoRoot, separatedDest),
        library_root: videoRoot,
        file_type: "video",
        extension: "mp4",
        quality: sourceVideoQuality,
        provider: videoProvider,
        provider_entity_type: "video",
        provider_id: providerId,
      });
      const dest = inlineExpected.expectedPath || separatedDest;
      const organizedVideoRoot = this.resolveLibraryRoot(dest) || videoRoot;
      const occupant = this.videoDestinationOccupant({
        destPath: dest,
        incomingProvider: videoProvider,
        incomingProviderId: providerId,
        incomingQuality: sourceVideoQuality,
      });
      if (occupant === "skip") {
        try { fs.rmSync(src, { force: true }); } catch (e) {
          console.warn("Failed to delete skipped video source", e);
        }
        return {
          type: "video",
          providerId,
          processedTrackIds: [],
          totalTracksInStaging: 1,
          importedTrackFileIds: {},
        };
      }
      this.ensureDir(path.dirname(dest));
      const previousVideos = listPreviousVideoFiles({
        provider: videoProvider,
        providerVideoId: providerId,
        newFilePath: dest,
      });

      let derivedVideoQuality = sourceVideoQuality;
      let libraryFileId: number | null = null;
      await this.holdImportFolders([
        src,
        dest,
        ...previousVideos.map((row) => row.resolvedPath),
      ], async () => {
      await this.placeVideo(src, dest);
      if (occupant) await withSqliteWriteGate(() => this.retireReplacedVideo(occupant, dest), "import:replaced-video");

      // Analyze file quality/resolution from the actual downloaded file.
      const metrics = await withHddIoPermit(this.importDiskMeta(), () => parseAudioFile(dest));
      derivedVideoQuality = deriveVideoQuality(metrics) ?? video.quality ?? null;
      const videoIdentity = resolveLibraryFileIdentity({
        artistId,
        albumId: video.album_id ? String(video.album_id) : null,
        mediaId: providerId,
        libraryRoot: organizedVideoRoot,
        fileType: "video",
        quality: derivedVideoQuality,
        provider: videoProvider,
        providerEntityType: "video",
        providerId,
      });
      const { retiredVideos, removedSiblings } = await withHddIoPermit(
        this.importDiskMeta(),
        async () => ({
          retiredVideos: unlinkRetiredLibraryFiles(previousVideos, dest, "video"),
          removedSiblings: this.unlinkSiblingMediaVariants(dest),
        }),
      );

      // Batch all per-video DB writes in a single transaction.
      const mediaWriteParams = {
        artistId,
        libraryId: raw.libraryId,
        albumId: video.album_id ? String(video.album_id) : null,
        mediaId: providerId,
        filePath: dest,
        libraryRoot: organizedVideoRoot,
        fileType: "video" as const,
        quality: derivedVideoQuality,
        namingTemplate: videoNamingTemplate,
        expectedPath: dest,
        bitDepth: metrics.bitDepth,
        sampleRate: metrics.sampleRate,
        bitrate: metrics.bitrate,
        codec: metrics.codec,
        videoCodec: metrics.videoCodec,
        channels: metrics.channels,
        width: metrics.width,
        height: metrics.height,
        provider: videoIdentity.provider,
        providerEntityType: videoIdentity.providerEntityType,
        providerId: videoIdentity.providerId,
        librarySlot: videoIdentity.librarySlot,
        canonicalArtistMbid: videoIdentity.canonicalArtistMbid,
        canonicalReleaseGroupMbid: videoIdentity.canonicalReleaseGroupMbid,
        canonicalReleaseMbid: videoIdentity.canonicalReleaseMbid,
        canonicalTrackMbid: videoIdentity.canonicalTrackMbid,
        canonicalRecordingMbid: videoIdentity.canonicalRecordingMbid,
      };
      const prepared = await this.prepareMediaFileWrite(mediaWriteParams);
      await withSqliteWriteGate(() => db.transaction(() => {
        libraryFileId = this.persistLibraryFile({
          ...mediaWriteParams,
          ...prepared,
        });

        try {
          recordHistoryEvent({
            artistId,
            albumId: video.album_id ? String(video.album_id) : null,
            mediaId: providerId,
            libraryFileId,
            eventType: HISTORY_EVENT_TYPES.TrackFileImported,
            quality: derivedVideoQuality,
            sourceTitle: video.title,
            data: {
              importedPath: dest,
            },
          });
        } catch (historyError) {
          console.warn(`[Organizer] Failed to record video import history for ${providerId}:`, historyError);
        }

        forgetRetiredLibraryFileRows(retiredVideos, dest, "video");
        this.forgetSiblingMediaVariantRows(removedSiblings, dest, "video");
      })(), "import:media-commit");
      });

      libraryVideoArtistChanged({
        name: resolvedArtistName,
        mbid: artistMbId || null,
      });

      await this.ensureVideoThumbnailSidecar({
        artistId,
        albumId: video.album_id ? String(video.album_id) : null,
        mediaId: providerId,
        mediaPath: dest,
        libraryRoot: organizedVideoRoot,
        provider: videoProvider,
        providerId,
        quality: derivedVideoQuality,
        namingTemplate: videoNamingTemplate,
        libraryFileId,
      });

      if (metadataConfig.save_nfo) {
        const videoNfoPath = path.join(path.dirname(dest), `${path.parse(dest).name}.nfo`);
        try {
          saveVideoNfoFile(videoProvider, providerId, videoNfoPath);
          await this.upsertLibraryFile({
            artistId,
            libraryId: raw.libraryId,
            albumId: video.album_id ? String(video.album_id) : null,
            mediaId: providerId,
            filePath: videoNfoPath,
            libraryRoot: organizedVideoRoot,
            fileType: "nfo",
            quality: derivedVideoQuality,
            namingTemplate: videoNamingTemplate,
            expectedPath: videoNfoPath,
          });
        } catch (error) {
          console.warn(`[Organizer] Failed to write video NFO for ${providerId}:`, error);
        }
      }

      onProgress?.({
        phase: "finalizing",
        currentFileNum: 1,
        totalFiles: 1,
        currentTrack: video.title,
        statusMessage: `Finalizing ${video.title}`,
      });

      // Return result for video
      return {
        type: "video",
        providerId,
        processedTrackIds: [providerId],
        totalTracksInStaging: 1,
        importedTrackFileIds: libraryFileId == null ? {} : { [providerId]: libraryFileId },
      };
    }

    // Fallback for any unhandled type (shouldn't happen)
    throw new Error(`[Organizer] Unhandled type: ${type}`);
  }
}
