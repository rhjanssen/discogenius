import { linkCachedMediaCoverSidecar } from "../metadata/media-cover-service.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { classifyUnmonitoredFileDeletes } from "./unmonitored-file-policy.js";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, batchDelete, batchRun, withSqliteWriteGate } from "../../database.js";
import {
  Config,
  getConfigSection,
  readConfig,
  type DiscoGeniusConfig,
} from "../config/config.js";
import {
  allowsInlineVideoPlacement,
} from "./video-folder-layout.js";
import { mainVideoMayFollowAudioRelationSql } from "../music/live-performance-markers.js";
import { VIDEO_ALBUM_ASSOCIATION_KIND_SQL } from "../music/video-album-association.js";
import { getNamingConfig, joinCappedFileName, renderFileStem, renderRelativePath, resolveArtistFolderFromRecord, type NamingContext, type library_root } from "../config/naming.js";
import { resolveArtistFolderForExpectedPath } from "../music/artist-paths.js";
import {
  getCurrentLibraryRootPath,
  resolveLibraryRootKey,
  resolveLibraryRootPath,
  resolveStoredLibraryPath,
  type CurrentLibraryRoots,
} from "./library-paths.js";
import { cleanPathLabel, extractNamingMbid } from "./import-discovery.js";
import {
  comparablePathColumnSql,
  isCaseInsensitivePath,
  normalizeComparablePath,
  normalizeResolvedPath,
  resolvedPathIsInsideRoot,
} from "./path-utils.js";
import { HISTORY_EVENT_TYPES, recordHistoryEvent } from "../commands/history-events.js";
import { emitFileAdded, emitFileDeleted, emitFileUpgraded } from "../commands/app-events.js";
import {
  resolveLibraryFileIdentities,
  resolveLibraryFileIdentity,
  type LibraryFileIdentity,
  type library_slot,
} from "./library-file-identity.js";
import { getCanonicalTrackPosition } from "../metadata/canonical-track-position.js";
import { parseFilenameDiscTrack } from "./library-scan-metadata-match.js";
import { isSpatialAudioQuality } from "../../utils/spatial-audio.js";
import { renderAudioRelativePathForLibrary } from "./audio-library-path.js";
import { getCanonicalAlbumMetadata, getCanonicalMediumNaming } from "../metadata/canonical-album-metadata.js";
import { ExtraFileService, FOLDER_SCOPED_METADATA_TYPES, isExtraFileType, isLyricExtraFileType, isMetadataExtraFileType } from "../extras/files/extra-file-service.js";
import { captureLinkedExtras, releaseExtrasForDeletedTrackFiles } from "../extras/files/extra-file-deletion.js";
import { LyricFileService } from "../extras/lyrics/lyric-file-service.js";
import { MetadataFileService, getMetadataType } from "../extras/metadata/files/metadata-file-service.js";
import { resolveVideoTypeSuffix } from "./video-naming.js";
import { isNonProviderSource, normalizeSourceProvider } from "../../utils/source-provider.js";
import { resolvePersistedVideoPlacement } from "../music/video-placement-resolver.js";
import {
  buildLibraryArtistMonitoredExistsSql,
  isArtistLibraryMonitored,
  loadArtistMetadataIdentity,
  resolveArtistMetadataId,
  resolveArtistMbid,
} from "../music/managed-artists.js";

function requireArtistMetadataId(artistKey: string | number): number {
  const metadataId = resolveArtistMetadataId(String(artistKey || "").trim());
  if (metadataId == null) {
    throw new Error(`Unknown artist identity: ${artistKey}`);
  }
  return metadataId;
}

function loadArtistNamePath(artistKey: string | number): {
  name?: string;
  mbid?: string | null;
  path?: string | null;
} | undefined {
  const identity = loadArtistMetadataIdentity(String(artistKey || "").trim());
  if (!identity) return undefined;
  return { name: identity.name, mbid: identity.mbid, path: identity.path };
}

export {
  VIDEO_TYPE_SUFFIXES,
  resolveVideoTypeSuffix,
  stemEndsWithVideoTypeSuffix,
} from "./video-naming.js";

export type ExistingLibraryFileIdentity = {
  id: number;
  library_id?: number | null;
  artist_metadata_id: number;
  album_id: number | null;
  media_id: number | null;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
  file_type: string;
  quality: string | null;
};

export function toTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getReleaseYear(releaseDate: string | null | undefined): string | null {
  if (!releaseDate) return null;
  const match = String(releaseDate).match(/^(\d{4})/);
  return match ? match[1] : null;
}

export function splitPathSegments(value: string | null | undefined): string[] {
  return String(value || "")
    .split(/[\\/]+/g)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

export function rebaseRelativePathPrefix(relativePath: string, sourcePrefix: string, destinationPrefix: string): string | null {
  const relativeSegments = splitPathSegments(relativePath);
  const sourceSegments = splitPathSegments(sourcePrefix);
  const destinationSegments = splitPathSegments(destinationPrefix);

  if (sourceSegments.length === 0 || relativeSegments.length < sourceSegments.length) {
    return null;
  }

  for (let index = 0; index < sourceSegments.length; index += 1) {
    if (normalizeComparablePath(relativeSegments[index]) !== normalizeComparablePath(sourceSegments[index])) {
      return null;
    }
  }

  const suffix = relativeSegments.slice(sourceSegments.length);
  return destinationSegments.length > 0 ? path.join(...destinationSegments, ...suffix) : path.join(...suffix);
}

export function hasMeaningfulLibraryFileChange(
  existing: ExistingLibraryFileIdentity,
  next: {
    artistId: string;
    albumId?: string | null;
    mediaId?: string | null;
    filePath: string;
    relativePath: string | null;
    libraryRoot: string | null;
    fileType: string;
    quality?: string | null;
  },
): boolean {
  return (
    existing.artist_metadata_id !== Number(next.artistId) ||
    (existing.album_id ?? null) !== (next.albumId ? Number(next.albumId) : null) ||
    (existing.media_id ?? null) !== (next.mediaId ? Number(next.mediaId) : null) ||
    normalizeResolvedPath(existing.file_path) !== normalizeResolvedPath(next.filePath) ||
    (existing.relative_path ?? null) !== (next.relativePath ?? null) ||
    (existing.library_root ?? null) !== (next.libraryRoot ?? null) ||
    existing.file_type !== next.fileType ||
    (existing.quality ?? null) !== (next.quality ?? null)
  );
}

export function removeEmptyParents(startDir: string, stopDir: string): number {
  const stop = path.resolve(stopDir);
  const stopKey = normalizeResolvedPath(stop);
  let current = path.resolve(startDir);
  let removed = 0;

  while (resolvedPathIsInsideRoot(current, stop) && normalizeResolvedPath(current) !== stopKey) {
    try {
      // A lexically contained path can still traverse a directory symlink or
      // Windows junction. Check the complete chain before touching the tree.
      let ancestor = current;
      while (true) {
        const stat = fs.lstatSync(ancestor);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return removed;
        if (normalizeResolvedPath(ancestor) === stopKey) break;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return removed;
        ancestor = parent;
      }
      const entries = fs.readdirSync(current);
      if (entries.length > 0) break;
      fs.rmdirSync(current);
      removed++;
    } catch {
      break;
    }
    current = path.dirname(current);
  }
  return removed;
}

export function normalizeInlineVideoTitle(value: string | null | undefined): string {
  return String(value || "")
    .toLowerCase()
    .replace(/\b(?:official|music|lyric|lyrics|visualizer|visualiser|video|hd|4k)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

type LibraryFileRow = {
  id: number;
  artist_metadata_id: string | number;
  album_id: string | number | null;
  media_id: string | number | null;
  canonical_artist_mbid?: string | null;
  canonical_release_group_mbid?: string | null;
  canonical_release_mbid?: string | null;
  canonical_track_mbid?: string | null;
  canonical_recording_mbid?: string | null;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
  file_type: string;
  extension: string;
  library_slot?: string | null;
  provider?: string | null;
  provider_entity_type?: string | null;
  provider_id?: string | null;
  // Quality metadata
  quality?: string | null;
  codec?: string | null;
  video_codec?: string | null;
  bitrate?: number | null;
  sample_rate?: number | null;
  bit_depth?: number | null;
  channels?: number | null;
  width?: number | null;
  height?: number | null;
};

type TrackedAssetRow = LibraryFileRow & {
  track_file_id?: number | null;
  relative_path: string | null;
  library_root: string;
  expected_path: string | null;
  verified_at: string | null;
  modified_at: string | null;
  created_at: string | null;
};

type CanonicalVideoLookupRow = {
  mbid: string | null;
  title: string | null;
  video_variant: string | null;
  is_video: number | null;
  metadata_status: string | null;
};

type CanonicalTrackLookupRow = {
  mbid: string;
  title: string | null;
  position: number | null;
  medium_position: number | null;
  recording_mbid: string | null;
  recording_title: string | null;
  recording_artist_mbid: string | null;
};

function expectedPathIdentityCacheKey(row: LibraryFileRow): string {
  return JSON.stringify([
    row.artist_metadata_id,
    row.album_id,
    row.media_id,
    row.file_type,
    row.quality,
    row.library_root,
    row.library_slot,
    row.provider,
    row.provider_entity_type,
    row.provider_id,
    row.canonical_artist_mbid,
    row.canonical_release_group_mbid,
    row.canonical_release_mbid,
    row.canonical_track_mbid,
    row.canonical_recording_mbid,
  ]);
}

function getCanonicalIdentityForLibraryFile(
  row: LibraryFileRow,
  cache?: ExpectedPathCache,
): LibraryFileIdentity {
  const cacheKey = cache ? expectedPathIdentityCacheKey(row) : "";
  const cached = cache?.identities.get(cacheKey);
  if (cached) return cached;

  const resolved = resolveLibraryFileIdentity({
    editionContext: "stored-file",
    artistId: row.artist_metadata_id,
    albumId: row.album_id,
    mediaId: row.media_id,
    fileType: row.file_type,
    quality: row.quality,
    libraryRoot: row.library_root,
    librarySlot: row.library_slot,
    provider: row.provider,
    providerEntityType: row.provider_entity_type,
    providerId: row.provider_id,
    canonicalArtistMbid: row.canonical_artist_mbid,
    canonicalReleaseGroupMbid: row.canonical_release_group_mbid,
    canonicalReleaseMbid: row.canonical_release_mbid,
    canonicalTrackMbid: row.canonical_track_mbid,
    canonicalRecordingMbid: row.canonical_recording_mbid,
  });
  if (cache) cache.identities.set(cacheKey, resolved);
  return resolved;
}

function getCanonicalVideoMetadataByMbid(recordingMbid: string | null | undefined): CanonicalVideoLookupRow | null {
  const mbid = String(recordingMbid || "").trim();
  if (!mbid) {
    return null;
  }

  return (db.prepare(`
    SELECT mbid,
           title,
           video_variant,
           is_video AS is_video,
           metadata_status AS metadata_status
    FROM Recordings
    WHERE mbid = ?
      AND is_video = 1
    LIMIT 1
  `).get(mbid) as CanonicalVideoLookupRow | undefined) ?? null;
}

function getCanonicalVideoMetadataForRow(row: LibraryFileRow, recordingMbid: string | null | undefined): CanonicalVideoLookupRow | null {
  const byMbid = getCanonicalVideoMetadataByMbid(recordingMbid);
  if (byMbid) {
    return byMbid;
  }

  const provider = String(row.provider || "").trim();
  const providerId = String(row.provider_id || row.media_id || "").trim();
  if (!provider || !providerId) {
    return null;
  }

  return (db.prepare(`
    SELECT
           CASE WHEN COUNT(DISTINCT recording.id) = 1 THEN MAX(recording.mbid) END AS mbid,
           CASE
             WHEN COUNT(DISTINCT recording.id) != 1 THEN NULL
             WHEN MAX(recording.title) IS NULL
               OR TRIM(MAX(recording.title)) = ''
               OR LOWER(TRIM(MAX(recording.title))) = 'unknown video'
             THEN COALESCE(NULLIF(TRIM(MAX(pi.title)), ''), MAX(recording.title))
             ELSE MAX(recording.title)
           END AS title,
           CASE WHEN COUNT(DISTINCT recording.id) = 1 THEN MAX(recording.video_variant) END AS video_variant,
           CASE WHEN COUNT(DISTINCT recording.id) = 1 THEN MAX(recording.is_video) END AS is_video,
           CASE WHEN COUNT(DISTINCT recording.id) = 1 THEN MAX(recording.metadata_status) END AS metadata_status
    FROM ProviderItems pi
    JOIN ProviderVideoMatches video_match
      ON video_match.provider_video_item_id = pi.id
     AND video_match.match_state = 'accepted'
    JOIN Recordings recording ON recording.id = video_match.recording_id
    WHERE pi.provider = ?
      AND pi.entity_type = 'video'
      AND pi.provider_id = ?
      AND recording.is_video = 1
    HAVING COUNT(DISTINCT recording.id) = 1
  `).get(provider, providerId) as CanonicalVideoLookupRow | undefined) ?? null;
}

function getCanonicalTrackMetadata(trackMbid: string | null | undefined): CanonicalTrackLookupRow | null {
  const mbid = String(trackMbid || "").trim();
  if (!mbid) {
    return null;
  }

  return (db.prepare(`
    SELECT t.mbid,
           t.title,
           t.position,
           t.medium_position,
           t.recording_mbid,
           r.title AS recording_title,
           r.artist_mbid AS recording_artist_mbid
    FROM Tracks t
    LEFT JOIN Recordings r ON r.mbid = t.recording_mbid
    WHERE t.mbid = ?
    LIMIT 1
  `).get(mbid) as CanonicalTrackLookupRow | undefined) ?? null;
}

export type RenamePreviewItem = {
  id: number;
  file_type: string;
  library_root: string;
  artist_metadata_id: number;
  album_id: number | null;
  media_id: number | null;
  file_path: string;
  expected_path: string | null;
  needs_rename: boolean;
  conflict: boolean;
  /** Selectable candidate; Apply must prove exact edition/quality/audio equality. */
  verify_duplicate?: boolean;
  /** When set, Apply will drop this file as a same-stem duplicate instead of renaming. */
  drop_duplicate?: boolean;
  missing: boolean;
  reason?: string;
  /** Human-readable conflict explanation for the preview UI. */
  conflict_message?: string;
  /** Set when the conflict is a duplicate track file that Apply resolves (one file per track per library). */
  duplicate_resolution?: import("./duplicate-track-files.js").DuplicateResolution;
};

export type RenameApplyResult = {
  renamed: number;
  skipped: number;
  conflicts: number;
  missing: number;
  cleanedDirectories: number;
  errors: Array<{ id: number; error: string }>;
};

export type RenameScopeOptions = {
  artistId?: string;
  albumId?: string;
  editionId?: string | number;
  releaseMbid?: string;
  libraryRoot?: string;
  fileTypes?: string[];
  limit?: number;
  offset?: number;
};

export type RenameStatusSummary = {
  total: number;
  scanned: number;
  limited: boolean;
  renameNeeded: number;
  conflicts: number;
  missing: number;
  sample: RenamePreviewItem[];
};

export type RenameDryRunMove = {
  from: string;
  to: string;
  fileType: string;
  conflict: boolean;
  duplicateResolution?: "delete-unlinked" | "unmapped" | "ambiguous";
};

export type RenameDryRunAlbum = {
  artistId: number;
  artistName: string;
  artistMbid: string | null;
  albumId: string | null;
  moves: RenameDryRunMove[];
  collisions: number;
  duplicates: number;
  overlongComponents: number;
  mbidFolderMerges: number;
};

export type RenameDryRunReport = {
  artists: number;
  albums: number;
  moves: number;
  collisions: number;
  duplicates: number;
  overlongComponents: number;
  mbidFolderMerges: number;
  byAlbum: RenameDryRunAlbum[];
};

type LibraryFileEventInput = {
  libraryFileId?: number | null;
  artistId: string | number;
  albumId?: string | number | null;
  mediaId?: string | number | null;
  fileType: string;
  filePath: string;
  libraryRoot?: string | null;
  quality?: string | null;
  previousPath?: string | null;
  previousQuality?: string | null;
  reason?: string | null;
  missing?: boolean;
};

export type LibraryFileStat = { size: number; modifiedAt: string };

/** Read outside any SQLite write section and pass as `fileStat`. */
export async function readLibraryFileStat(filePath: string): Promise<LibraryFileStat | null> {
  try {
    const stats = await fs.promises.stat(filePath);
    return { size: stats.size, modifiedAt: stats.mtime.toISOString() };
  } catch {
    return null;
  }
}

/** Stream a file once to compute a `sha256:<hex>` content digest. */
export async function computeFileSha256(filePath: string): Promise<string | null> {
  try {
    return await new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(`sha256:${hash.digest("hex")}`));
      stream.on("error", reject);
    });
  } catch {
    return null;
  }
}

export type LibraryFileUpsertParams = {
  artistId: string;
  libraryId?: number | null;
  albumId?: string | null;
  mediaId?: string | null;
  trackFileId?: number | null;
  filePath: string;
  libraryRoot: string;
  fileType: "track" | "video" | "cover" | "video_cover" | "video_thumbnail" | "nfo" | "lyrics" | string;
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
  removeFromUnmapped?: boolean;
  /**
   * Size and mtime read before the write section (`readLibraryFileStat`).
   * `null` records a file that is not on disk yet.
   */
  fileStat: LibraryFileStat | null;
  fileHash?: string | null;
  managedTagFingerprint?: string | null;
  replaygainTrackGain?: number | null;
  replaygainTrackPeak?: number | null;
  replaygainAlbumGain?: number | null;
  replaygainAlbumPeak?: number | null;
  flacLevel8Checked?: number | null;
  canonicalArtistMbid?: string | null;
  canonicalReleaseGroupMbid?: string | null;
  canonicalReleaseMbid?: string | null;
  canonicalTrackMbid?: string | null;
  canonicalRecordingMbid?: string | null;
  provider?: string | null;
  providerEntityType?: string | null;
  providerId?: string | null;
  /**
   * Where the bytes came from: a provider id (tidal, apple, deezer, youtube, ...)
   * for a download import, or `external` for a manual/unmapped import. Omitted
   * means "not stated" and never overwrites a known source.
   */
  sourceProvider?: string | null;
  librarySlot?: library_slot | string | null;
  sourceAudioVariantId?: number | null;
  fileClass?: "audio" | "video" | string | null;
  sourceQuality?: string | null;
  importedQuality?: string | null;
};

type ResolvableLibraryFileRow = {
  file_path: string;
  relative_path?: string | null;
  library_root?: string | null;
};

type RebaseLibraryFileRow = {
  id: number;
  artist_metadata_id: number;
  album_id: number | null;
  media_id: number | null;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
  file_type: string;
  quality: string | null;
};

/**
 * Catalog path under the stereo music root for an inline video beside its
 * associated audio track. Always uses the stereo library (`music`), never spatial —
 * Atmos folders stay Atmos audio only.
 *
 * Callers must already have confirmed `provider_video_for` → audio recording →
 * monitored nonspatial library release group; this helper only resolves the
 * filename stem.
 */
function resolveCanonicalInlineAudioExpectedPath(
  artistId: string | number,
  inlineTrackId: number,
  placementLibraryId: number,
  cache?: ExpectedPathCache,
): string | null {
  const artist = loadArtistNamePath(artistId);
  if (!artist) return null;
  const artistMbId = artist.mbid ? String(artist.mbid) : String(artistId);

  const track = db.prepare(`
    SELECT t.title,
           t.position,
           t.number,
           t.medium_position,
           ar.mbid AS release_mbid,
           ar.release_group_mbid,
           a.title AS album_title,
           a.primary_type,
           a.first_release_date
    FROM Tracks t
    JOIN AlbumEditions ar
      ON ar.id = t.album_edition_id
      OR (t.album_edition_id IS NULL AND ar.mbid = t.release_mbid)
    JOIN Albums a
      ON a.id = ar.release_group_id
      OR (ar.release_group_id IS NULL AND a.mbid = ar.release_group_mbid)
    JOIN LibraryEditions selected
      ON selected.edition_id = ar.id AND selected.library_id = ?
    JOIN Libraries library ON library.id = selected.library_id AND library.enabled = 1
    JOIN quality_profiles quality_profile ON quality_profile.id = library.quality_profile_id
    WHERE t.id = ?
      AND a.artist_mbid = ?
      AND NOT EXISTS (
        SELECT 1
        FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
        WHERE allowed.value = 'spatial'
      )
    LIMIT 1
  `).get(placementLibraryId, inlineTrackId, artistMbId) as {
    title?: string | null;
    position?: number | null;
    number?: string | null;
    medium_position?: number | null;
    album_title?: string | null;
    primary_type?: string | null;
    first_release_date?: string | null;
    release_group_mbid?: string | null;
  } | undefined;
  if (!track?.album_title) return null;

  const naming = cache?.configSnapshot.naming ?? getNamingConfig();
  const artistName = String(artist.name || "Unknown Artist");
  const artistFolder = resolveArtistFolderForExpectedPath({
    artistName,
    artistMbId,
    existingPath: artist.path || null,
  });
  const renderedTrackPath = renderRelativePath(naming.album_track_path_single, {
    artistName,
    artistId: String(artistId),
    artistMbId,
    albumTitle: track.album_title,
    albumMbId: track.release_group_mbid || null,
    releaseGroupMbId: track.release_group_mbid || null,
    albumType: track.primary_type || null,
    albumYear: getReleaseYear(track.first_release_date),
    editionYear: getReleaseYear(track.first_release_date),
    releaseYear: getReleaseYear(track.first_release_date),
    trackTitle: track.title || "Unknown Track",
    trackNumber: Number(track.position || track.number || 0),
    volumeNumber: Number(track.medium_position || 1),
  });
  return path.join(
    cache?.libraryRoots.music ?? getCurrentLibraryRootPath("music"),
    artistFolder,
    joinCappedFileName(renderedTrackPath, ".flac"),
  );
}

/** An Atmos file may stay in the stereo library only while it is the only version of that edition's track there. */
function hasStereoSiblingInMusicLibrary(row: LibraryFileRow): boolean {
  if (!row.canonical_track_mbid) return false;
  const siblings = db.prepare(`
    SELECT file_path, library_root, relative_path, quality FROM TrackFiles
    WHERE canonical_track_mbid = ? AND file_type = 'track' AND file_path <> ? AND missing_since IS NULL
  `).all(row.canonical_track_mbid, row.file_path) as Array<{ file_path: string; library_root: string; relative_path: string | null; quality: string | null }>;
  return siblings.some((sibling) => !isSpatialAudioQuality(sibling.quality)
    && resolveLibraryRootKey(sibling.library_root, sibling.file_path) === "music"
    && fs.existsSync(resolveStoredLibraryPath({
      filePath: sibling.file_path, libraryRoot: sibling.library_root, relativePath: sibling.relative_path,
    })));
}

function resolveExpectedLibraryRootKey(
  row: LibraryFileRow,
  cache?: ExpectedPathCache,
): library_root | null {
  const videoFolderLayout = cache?.configSnapshot.path.video_folder_layout
    ?? getConfigSection("path")?.video_folder_layout;
  // An inline file's library_root is "music". Switching the layout to
  // separated must retarget it to the video library, not rename it in the
  // album folder with video-filename tokens.
  if (
    (row.file_type === "video" || row.file_type === "video_thumbnail")
    && !allowsInlineVideoPlacement(videoFolderLayout)
  ) {
    return "videos";
  }

  const resolved = resolveLibraryRootKey(
    row.library_root,
    row.file_path,
    cache?.libraryRoots,
  );
  if (resolved === "music" && row.file_type === "track" && isSpatialAudioQuality(row.quality)
    && hasStereoSiblingInMusicLibrary(row)) {
    return "spatial";
  }
  if (resolved) {
    return resolved;
  }

  const slot = String(row.library_slot || "").trim().toLowerCase();
  if (slot === "video" || row.file_type === "video" || row.file_type === "video_thumbnail") {
    return "videos";
  }
  if (slot === "spatial" || isSpatialAudioQuality(row.quality)) {
    return "spatial";
  }
  if (slot === "stereo" || row.file_type === "track" || row.file_type === "lyrics") {
    return "music";
  }

  if (row.file_type === "video" || row.file_type === "video_thumbnail" || row.library_slot === "video") {
    return "videos";
  }

  const videoProviderId = String(row.provider_id || row.media_id || "").trim();
  if (videoProviderId) {
    const isVideo = db.prepare(`
      SELECT 1
      FROM ProviderItems pi
      JOIN ProviderVideoMatches video_match
        ON video_match.provider_video_item_id = pi.id
       AND video_match.match_state = 'accepted'
      JOIN Recordings r ON r.id = video_match.recording_id
      WHERE pi.entity_type = 'video'
        AND CAST(pi.provider_id AS TEXT) = CAST(? AS TEXT)
        AND r.is_video = 1
      LIMIT 1
    `).get(videoProviderId);
    if (isVideo) {
      return "videos";
    }
  }

  return null;
}

/**
 * Per-call read cache for computeExpectedPath so a batch of rows (e.g. a rename
 * preview) resolves the shared artist row + album metadata once instead of once
 * per row. Pure reads only; create a fresh cache per batch (never share one
 * across a mutation).
 */
export interface ExpectedPathCache {
  /** One immutable settings view for the whole batch; workers see changes on the next batch. */
  configSnapshot: Readonly<DiscoGeniusConfig>;
  /** Resolved roots derived from configSnapshot (and any process env overrides). */
  libraryRoots: CurrentLibraryRoots;
  artists: Map<string, { name?: string; mbid?: string | null; path?: string | null } | undefined>;
  albums: Map<string, ReturnType<typeof getCanonicalAlbumMetadata>>;
  /** Fully resolved file identity, including selected-release hybrid remaps. */
  identities: Map<string, LibraryFileIdentity>;
  /** Resolved artist folder by artist_id (constant across an artist's rows). */
  artistFolders: Map<string, string>;
  /** Rendered album-dir (relative), keyed by every album-level naming input. */
  albumDirs: Map<string, string>;
  /** Canonical track metadata by track mbid — bulk-loaded once per batch (Lidarr GetTracksByReleases). */
  trackMeta: Map<string, CanonicalTrackLookupRow | null>;
  /** ArtistMetadata (name/mbid) by mbid — bulk-loaded once per batch. */
  artistMeta: Map<string, { name?: string; mbid?: string | null } | null>;
  /** Parsed AlbumEditions.media by release mbid and medium position. */
  mediums: Map<string, { mediumName: string | null; mediumFormat: string | null }>;
  /** Rename batches collect candidate paths, then resolve all occupants in one indexed query. */
  trackCollisionMode: "database" | "collect" | "loaded";
  pendingTrackPaths: Map<string, string>;
  trackPathOwners: Map<string, Set<number>>;
}

export function createExpectedPathCache(
  options: { deferTrackCollisionLookup?: boolean } = {},
): ExpectedPathCache {
  const configSnapshot = readConfig();
  const libraryRoots: CurrentLibraryRoots = {
    music: Config.getMusicPath(configSnapshot.path),
    spatial: Config.getSpatialPath(configSnapshot.path),
    videos: Config.getVideoPath(configSnapshot.path),
  };
  return {
    configSnapshot,
    libraryRoots,
    artists: new Map(),
    albums: new Map(),
    identities: new Map(),
    artistFolders: new Map(),
    albumDirs: new Map(),
    trackMeta: new Map(),
    artistMeta: new Map(),
    mediums: new Map(),
    trackCollisionMode: options.deferTrackCollisionLookup ? "collect" : "database",
    pendingTrackPaths: new Map(),
    trackPathOwners: new Map(),
  };
}

/**
 * Bulk-load canonical track metadata (and the tracks' recording artist metadata)
 * for a whole rename/backfill batch in bounded query chunks, instead of one query
 * per row inside computeExpectedPath. This is the Discogenius equivalent of
 * Lidarr loading all of an artist/album's tracks once before computing paths in
 * memory. Chunked to stay under SQLite's bound-parameter ceiling.
 */
export function preloadCanonicalTrackMeta(trackMbids: Array<string | null | undefined>, cache: ExpectedPathCache): void {
  const mbids = Array.from(new Set(trackMbids.map((m) => String(m || "").trim()).filter(Boolean)))
    .filter((m) => !cache.trackMeta.has(m));
  const artistMbids = new Set<string>();
  for (let i = 0; i < mbids.length; i += 400) {
    const chunk = mbids.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT t.mbid, t.title, t.position, t.medium_position, t.recording_mbid,
             r.title AS recording_title, r.artist_mbid AS recording_artist_mbid
      FROM Tracks t
      LEFT JOIN Recordings r ON r.mbid = t.recording_mbid
      WHERE t.mbid IN (${marks})
    `).all(...chunk) as CanonicalTrackLookupRow[];
    const byMbid = new Map(rows.map((row) => [String(row.mbid), row]));
    for (const mbid of chunk) {
      const row = byMbid.get(mbid) ?? null;
      cache.trackMeta.set(mbid, row);
      const artistMbid = String(row?.recording_artist_mbid || "").trim();
      if (artistMbid) artistMbids.add(artistMbid);
    }
  }

  const artistList = Array.from(artistMbids).filter((m) => !cache.artistMeta.has(m));
  for (let i = 0; i < artistList.length; i += 400) {
    const chunk = artistList.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db.prepare(`SELECT name, mbid FROM ArtistMetadata WHERE mbid IN (${marks})`)
      .all(...chunk) as Array<{ name?: string; mbid?: string | null }>;
    const byMbid = new Map(rows.map((row) => [String(row.mbid), row]));
    for (const mbid of chunk) cache.artistMeta.set(mbid, byMbid.get(mbid) ?? null);
  }
}

/**
 * Resolve the canonical identity once for every row before rendering paths.
 * Hybrid provider albums can remap a source track onto a different track on the
 * selected MusicBrainz release, so preloading raw TrackFiles MBIDs is not enough.
 */
export function preloadExpectedPathIdentities(rows: LibraryFileRow[], cache: ExpectedPathCache): void {
  const unresolvedRows: LibraryFileRow[] = [];
  for (const row of rows) {
    if (!cache.identities.has(expectedPathIdentityCacheKey(row))) {
      unresolvedRows.push(row);
    }
  }
  const resolved = resolveLibraryFileIdentities(unresolvedRows.map((row) => ({
    editionContext: "stored-file",
    artistId: row.artist_metadata_id,
    albumId: row.album_id,
    mediaId: row.media_id,
    fileType: row.file_type,
    quality: row.quality,
    libraryRoot: row.library_root,
    librarySlot: row.library_slot,
    provider: row.provider,
    providerEntityType: row.provider_entity_type,
    providerId: row.provider_id,
    canonicalArtistMbid: row.canonical_artist_mbid,
    canonicalReleaseGroupMbid: row.canonical_release_group_mbid,
    canonicalReleaseMbid: row.canonical_release_mbid,
    canonicalTrackMbid: row.canonical_track_mbid,
    canonicalRecordingMbid: row.canonical_recording_mbid,
  })));
  for (let index = 0; index < unresolvedRows.length; index += 1) {
    cache.identities.set(
      expectedPathIdentityCacheKey(unresolvedRows[index]!),
      resolved[index]!,
    );
  }
  const resolvedTrackMbids = rows.map(
    (row) => cache.identities.get(expectedPathIdentityCacheKey(row))?.canonicalTrackMbid ?? null,
  );
  preloadCanonicalTrackMeta(resolvedTrackMbids, cache);
}

/**
 * Finish a deferred collision pass with bounded indexed lookups. The first path
 * render collects unsuffixed candidate paths; only rows with an actual occupant
 * need to be rendered again with spatial/stereo disambiguation enabled.
 */
export function preloadExpectedTrackPathOccupants(cache: ExpectedPathCache): void {
  if (cache.trackCollisionMode !== "collect") return;

  const paths = Array.from(cache.pendingTrackPaths.values());
  for (let i = 0; i < paths.length; i += 400) {
    const chunk = paths.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT id, file_path
      FROM TrackFiles
      WHERE file_type = 'track'
        AND file_path IN (${marks})
    `).all(...chunk) as Array<{ id: number; file_path: string }>;
    for (const row of rows) {
      const key = normalizeResolvedPath(row.file_path);
      const owners = cache.trackPathOwners.get(key) ?? new Set<number>();
      owners.add(Number(row.id));
      cache.trackPathOwners.set(key, owners);
    }
  }
  cache.trackCollisionMode = "loaded";
}

export function hasExpectedTrackPathConflict(
  cache: ExpectedPathCache,
  expectedPath: string | null | undefined,
  rowId: number,
): boolean {
  if (cache.trackCollisionMode !== "loaded" || !expectedPath) return false;
  const owners = cache.trackPathOwners.get(normalizeResolvedPath(expectedPath));
  return Boolean(owners && Array.from(owners).some((ownerId) => ownerId !== rowId));
}

function cachedMediumNaming(
  cache: ExpectedPathCache | undefined,
  releaseMbid: string | null | undefined,
  position: number | null | undefined,
): { mediumName: string | null; mediumFormat: string | null } {
  if (!cache) return getCanonicalMediumNaming(releaseMbid, position);
  const key = `${releaseMbid ?? ""}|${position ?? ""}`;
  const hit = cache.mediums.get(key);
  if (hit) return hit;
  const resolved = getCanonicalMediumNaming(releaseMbid, position);
  cache.mediums.set(key, resolved);
  return resolved;
}

function mustDisambiguateTrackPath(
  expectedPath: string,
  rowId: number,
  cache?: ExpectedPathCache,
): boolean {
  if (!cache || cache.trackCollisionMode === "database") {
    return Boolean(db.prepare(`
      SELECT id FROM TrackFiles
      WHERE file_type = 'track' AND file_path = ? AND id != ?
      LIMIT 1
    `).get(expectedPath, rowId));
  }

  const key = normalizeResolvedPath(expectedPath);
  if (cache.trackCollisionMode === "collect") {
    cache.pendingTrackPaths.set(key, expectedPath);
    return false;
  }
  return hasExpectedTrackPathConflict(cache, expectedPath, rowId);
}

function chooseTrackForFilename<T extends {
  medium_position: number | null;
  position: number | null;
}>(rows: T[], filePath: string): T | null {
  if (rows.length === 1) return rows[0];
  const disc = parseFilenameDiscTrack(filePath);
  if (!disc) return null;
  const hits = rows.filter((row) =>
    Number(row.medium_position || 1) === disc.medium
    && Number(row.position || 0) === disc.position
  );
  return hits.length === 1 ? hits[0] : null;
}

/** The edition already named in the file's folder, whether or not it is
 * monitored. Several tracks for one recording stay unresolved unless the
 * filename's disc and position pick one. A later mbid that is not an edition
 * is ignored. */
function pathEditionTrackForPath(
  filePath: string,
  recordingMbid: string | null,
): { releaseMbid: string; releaseGroupMbid: string; trackMbid: string } | null {
  if (!recordingMbid) return null;
  const mbids = [...filePath.matchAll(/\{mbid-([0-9a-f-]{36})\}/gi)].map((match) => match[1]);
  for (let index = mbids.length - 1; index >= 0; index -= 1) {
    const rows = db.prepare(`
      SELECT ae.mbid AS release_mbid, al.mbid AS release_group_mbid, t.mbid AS track_mbid,
             t.medium_position AS medium_position, t.position AS position
      FROM AlbumEditions ae
      JOIN Albums al ON al.id = ae.release_group_id
      JOIN Tracks t ON t.album_edition_id = ae.id
      JOIN Recordings r ON r.id = t.recording_id AND r.mbid = ?
      WHERE ae.mbid = ?
    `).all(recordingMbid, mbids[index]) as Array<{
      release_mbid: string;
      release_group_mbid: string;
      track_mbid: string;
      medium_position: number | null;
      position: number | null;
    }>;
    if (rows.length === 0) continue;
    const chosen = chooseTrackForFilename(rows, filePath);
    if (!chosen) return null;
    return {
      releaseMbid: chosen.release_mbid,
      releaseGroupMbid: chosen.release_group_mbid,
      trackMbid: chosen.track_mbid,
    };
  }
  return null;
}

/** When the chosen edition lists this recording more than once, the filename
 * disc and position select the track. One track, or no filename hit, leaves
 * the caller's choice alone. */
function filenameTrackOnRelease(
  filePath: string,
  releaseMbid: string,
  recordingMbid: string,
): string | null {
  const rows = db.prepare(`
    SELECT t.mbid AS track_mbid, t.medium_position AS medium_position, t.position AS position
    FROM Tracks t
    JOIN AlbumEditions ae ON ae.id = t.album_edition_id
    JOIN Recordings r ON r.id = t.recording_id
    WHERE ae.mbid = ? AND r.mbid = ?
  `).all(releaseMbid, recordingMbid) as Array<{
    track_mbid: string;
    medium_position: number | null;
    position: number | null;
  }>;
  if (rows.length < 2) return null;
  return chooseTrackForFilename(rows, filePath)?.track_mbid ?? null;
}

export class LibraryFilesService {
  private static buildFileEventPayload(input: LibraryFileEventInput) {
    return {
      libraryFileId: input.libraryFileId ?? null,
      artistId: String(input.artistId),
      albumId: input.albumId == null ? null : String(input.albumId),
      mediaId: input.mediaId == null ? null : String(input.mediaId),
      fileType: input.fileType,
      filePath: input.filePath,
      libraryRoot: input.libraryRoot ?? null,
      quality: input.quality ?? null,
      previousPath: input.previousPath ?? null,
      previousQuality: input.previousQuality ?? null,
      reason: input.reason ?? null,
      missing: input.missing === true,
      timestamp: new Date().toISOString(),
    };
  }

  static emitFileAdded(input: LibraryFileEventInput) {
    emitFileAdded(this.buildFileEventPayload(input));
  }

  static emitFileDeleted(input: LibraryFileEventInput) {
    emitFileDeleted(this.buildFileEventPayload(input));
  }

  static emitFileUpgraded(input: LibraryFileEventInput) {
    emitFileUpgraded(this.buildFileEventPayload(input));
  }

  static isTrackedAssetFileType(fileType: string): boolean {
    return isExtraFileType(fileType);
  }

  static resolveExistingFiles<T extends ResolvableLibraryFileRow>(rows: T[]): T[] {
    const resolvedRows: T[] = [];

    for (const row of rows) {
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root ?? null,
        relativePath: row.relative_path ?? null,
      });

      if (!fs.existsSync(resolvedFilePath)) {
        continue;
      }

      const resolvedRoot = row.library_root
        ? resolveLibraryRootPath(row.library_root, row.file_path)
        : null;

      resolvedRows.push({
        ...row,
        file_path: resolvedFilePath,
        relative_path: resolvedRoot
          ? path.relative(resolvedRoot, resolvedFilePath)
          : row.relative_path ?? null,
        library_root: resolvedRoot ?? row.library_root ?? null,
      });
    }

    return resolvedRows;
  }

  static rebaseArtistPathsAfterMove(options: {
    artistId: string;
    sourcePath: string;
    destinationPath: string;
  }): { updated: number } {
    // A move spans all playable and sidecar tables. If any later row fails,
    // the caller rolls the directories back to their source locations; keeping
    // earlier row updates would then point the database at paths that no longer
    // exist. Commit the entire rebase as one write set, and only emit events
    // after that commit succeeds.
    const artistMetadataId = resolveArtistMetadataId(options.artistId);
    const artistMbid = resolveArtistMbid(options.artistId) ?? options.artistId;
    if (artistMetadataId == null) return { updated: 0 };
    const fileEvents: LibraryFileEventInput[] = [];
    const updated = db.transaction(() => {
      const rows = db.prepare(`
        SELECT id, library_id, artist_metadata_id, NULL AS album_id, provider_id AS media_id, file_path, relative_path, library_root, file_type, quality
        FROM TrackFiles
        WHERE artist_metadata_id = ?
      `).all(artistMetadataId) as RebaseLibraryFileRow[];

      let updatedCount = 0;
      const update = db.prepare(`
        UPDATE TrackFiles
        SET file_path = ?,
            relative_path = ?,
            expected_path = ?,
            needs_rename = 0,
            verified_at = CURRENT_TIMESTAMP,
            modified_at = CASE
              WHEN ? IS NOT NULL THEN ?
              ELSE modified_at
            END
        WHERE id = ?
      `);

      for (const row of rows) {
        const currentRoot = resolveLibraryRootPath(row.library_root, row.file_path);
        if (!currentRoot) {
          continue;
        }

        const currentRelativePath = row.relative_path || path.relative(currentRoot, row.file_path);
        const rebasedRelativePath = rebaseRelativePathPrefix(
          currentRelativePath,
          options.sourcePath,
          options.destinationPath,
        );

        if (!rebasedRelativePath) {
          continue;
        }

        const nextFilePath = path.join(currentRoot, rebasedRelativePath);
        let modifiedAt: string | null = null;
        try {
          modifiedAt = fs.statSync(nextFilePath).mtime.toISOString();
        } catch {
          modifiedAt = null;
        }

        update.run(
          nextFilePath,
          rebasedRelativePath,
          nextFilePath,
          modifiedAt,
          modifiedAt,
          row.id,
        );

        fileEvents.push({
          libraryFileId: row.id,
          artistId: row.artist_metadata_id,
          albumId: row.album_id,
          mediaId: row.media_id,
          fileType: row.file_type,
          filePath: nextFilePath,
          libraryRoot: row.library_root,
          quality: row.quality,
          previousPath: row.file_path,
          reason: "artist-folder-move",
        });
        updatedCount += 1;
      }

      // Rebase sidecar tables in the same transaction as TrackFiles.
      const sidecarTables = ["MetadataFiles", "LyricFiles", "ExtraFiles"] as const;
      for (const table of sidecarTables) {
        const fileTypeSql = table === "LyricFiles" ? "'lyrics' AS file_type" : "file_type AS file_type";
        const qualitySql = table === "LyricFiles" ? "quality AS quality" : "NULL AS quality";

        const sidecarRows = db.prepare(`
          SELECT id AS id,
            artist_id AS artist_metadata_id,
            COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
            COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
            file_path AS file_path,
            relative_path AS relative_path,
            library_root AS library_root,
            ${fileTypeSql},
            ${qualitySql}
          FROM ${table}
          WHERE artist_id = ?
        `).all(artistMbid) as RebaseLibraryFileRow[];

        const sidecarUpdate = db.prepare(`
          UPDATE ${table}
          SET file_path = ?,
              relative_path = ?,
              expected_path = ?,
              needs_rename = 0,
              last_updated = CURRENT_TIMESTAMP
          WHERE id = ?
        `);

        for (const row of sidecarRows) {
          const currentRoot = resolveLibraryRootPath(row.library_root, row.file_path);
          if (!currentRoot) {
            continue;
          }

          const currentRelativePath = row.relative_path || path.relative(currentRoot, row.file_path);
          const rebasedRelativePath = rebaseRelativePathPrefix(
            currentRelativePath,
            options.sourcePath,
            options.destinationPath,
          );

          if (!rebasedRelativePath) {
            continue;
          }

          const nextFilePath = path.join(currentRoot, rebasedRelativePath);
          sidecarUpdate.run(
            nextFilePath,
            rebasedRelativePath,
            nextFilePath,
            row.id,
          );

          fileEvents.push({
            libraryFileId: row.id,
            artistId: row.artist_metadata_id,
            albumId: row.album_id,
            mediaId: row.media_id,
            fileType: row.file_type,
            filePath: nextFilePath,
            libraryRoot: row.library_root,
            quality: row.quality,
            previousPath: row.file_path,
            reason: "artist-folder-move",
          });
          updatedCount += 1;
        }
      }

      return updatedCount;
    })();

    for (const event of fileEvents) {
      this.emitFileUpgraded(event);
    }
    return { updated };
  }

  static computeExpectedPath(row: LibraryFileRow, cache?: ExpectedPathCache): { expectedPath: string | null; reason?: string } {
    const pathConfig = cache?.configSnapshot.path ?? getConfigSection("path");
    const videoFolderLayout = pathConfig?.video_folder_layout || "separated";
    const canonicalIdentity = getCanonicalIdentityForLibraryFile(row, cache);
    // Audio track rows never resolve a video path, but the canonical-video lookup
    // runs 1-2 DB queries per row that always return null for them. Skip it for
    // plain tracks — the dominant case in a rename/backfill batch — and only pay
    // it for the video/sidecar file types that actually consume canonicalVideo.
    const canonicalVideo = row.file_type === "track"
      ? null
      : getCanonicalVideoMetadataForRow(row, canonicalIdentity.canonicalRecordingMbid);

    if (allowsInlineVideoPlacement(videoFolderLayout) && row.media_id && (row.file_type === "video" || row.file_type === "video_thumbnail" || row.file_type === "nfo")) {
      if (canonicalVideo) {
        const recordingMbid = canonicalIdentity.canonicalRecordingMbid || null;
        const videoRecordingId = (() => {
          if (recordingMbid) {
            const byMbid = db.prepare(`SELECT id FROM Recordings WHERE mbid = ? AND is_video = 1 LIMIT 1`)
              .get(recordingMbid) as { id?: number } | undefined;
            if (byMbid?.id) return Number(byMbid.id);
          }
          const provider = String(row.provider || canonicalIdentity.provider || "").trim();
          const providerId = String(row.provider_id || row.media_id || "").trim();
          if (!provider || !providerId) return null;
          const byOffer = db.prepare(`
            SELECT CASE
              WHEN COUNT(DISTINCT video_match.recording_id) = 1
              THEN MAX(video_match.recording_id)
            END AS recording_id
            FROM ProviderItems item
            JOIN ProviderVideoMatches video_match
              ON video_match.provider_video_item_id = item.id
             AND video_match.match_state = 'accepted'
            WHERE item.provider = ? AND item.entity_type = 'video'
              AND CAST(item.provider_id AS TEXT) = CAST(? AS TEXT)
          `).get(provider, providerId) as { recording_id?: number | null } | undefined;
          return byOffer?.recording_id == null ? null : Number(byOffer.recording_id);
        })();
        // Where this video goes was decided by curation and stored on
        // LibraryVideos. Re-deriving it here is what let rename and scan
        // disagree about the same file's home and duplicate it; this now reads
        // the one stored answer. Spatial folders stay Atmos audio only — inline
        // always targets a stereo music root.
        const persistedPlacement = videoRecordingId
          ? resolvePersistedVideoPlacement(videoRecordingId)
          : null;
        const relatedAudio = persistedPlacement?.mode === "inline"
          && persistedPlacement.inlineAudioRecordingId != null
          ? db.prepare(`
              SELECT
                audio.id AS audio_recording_id,
                audio.mbid AS audio_recording_mbid,
                COALESCE(track.title, audio.title) AS audio_title,
                1 AS nonspatial_monitored
              FROM Recordings audio
              LEFT JOIN Tracks track ON track.id = ?
              WHERE audio.id = ?
            `).get(
              persistedPlacement.inlineTrackId,
              persistedPlacement.inlineAudioRecordingId,
            ) as {
              audio_recording_id?: number;
              audio_recording_mbid?: string | null;
              audio_title?: string | null;
              nonspatial_monitored?: number;
            } | undefined
          : undefined;

        if (relatedAudio?.audio_recording_id && Boolean(relatedAudio.nonspatial_monitored)) {
          // Nonspatial TrackFile only — never park MVs beside a spatial/Atmos copy.
          const audioTrack = db.prepare(`
              SELECT
                tf.id, tf.artist_metadata_id, NULL AS album_id, tf.provider_id AS media_id,
                tf.canonical_artist_mbid, tf.canonical_release_group_mbid, tf.canonical_release_mbid,
                tf.canonical_track_mbid, tf.canonical_recording_mbid,
                tf.file_path, tf.relative_path, tf.library_root, tf.file_type, tf.extension,
                tf.quality, tf.codec, tf.bitrate, tf.sample_rate, tf.bit_depth, tf.channels
              FROM TrackFiles tf
              JOIN Libraries library ON library.id = tf.library_id
              JOIN quality_profiles quality_profile ON quality_profile.id = library.quality_profile_id
              WHERE tf.track_id = ?
                AND tf.library_id = ?
                AND tf.file_type = 'track'
                AND library.enabled = 1
                AND NOT EXISTS (
                  SELECT 1
                  FROM json_each(COALESCE(quality_profile.allowed_source_formats, '[]')) allowed
                  WHERE allowed.value = 'spatial'
                )
              ORDER BY tf.id ASC
              LIMIT 1
            `).get(
              persistedPlacement!.inlineTrackId,
              persistedPlacement!.placementLibraryId,
            ) as LibraryFileRow | undefined;

          let audioExpectedPath: string | null = audioTrack
            ? LibraryFilesService.computeExpectedPath(audioTrack, cache).expectedPath
            : null;
          // Catalog stereo-root fallback when the stereo file is not on disk yet.
          audioExpectedPath ||= resolveCanonicalInlineAudioExpectedPath(
            row.artist_metadata_id,
            persistedPlacement!.inlineTrackId!,
            persistedPlacement!.placementLibraryId!,
            cache,
          );

          if (audioExpectedPath) {
            const audioExpectedDir = path.dirname(audioExpectedPath);
            const audioExpectedStem = path.parse(audioExpectedPath).name;
            let ext = row.extension || "";
            if (!ext) {
              if (row.file_type === "video") {
                ext = (row.file_path ? path.extname(row.file_path).replace(".", "") : "") || "mp4";
              } else if (row.file_type === "video_thumbnail") {
                ext = "jpg";
              } else if (row.file_type === "nfo") {
                ext = "nfo";
              }
            }
            const trackedVideo = row.file_type !== "video"
              ? db.prepare(`
                  SELECT id, artist_metadata_id, NULL AS album_id, provider_id AS media_id,
                         canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
                         file_path, relative_path, library_root, file_type, extension,
                         provider, provider_entity_type, provider_id,
                         quality, codec, bitrate, sample_rate, bit_depth, channels
                  FROM TrackFiles
                  WHERE file_type = 'video'
                    AND (
                      (
                        ? IS NOT NULL
                        AND canonical_recording_mbid = ?
                      )
                      OR (
                        provider = ?
                        AND provider_entity_type = 'video'
                        AND provider_id = ?
                      )
                    )
                  LIMIT 1
                `).get(
                  canonicalIdentity.canonicalRecordingMbid,
                  canonicalIdentity.canonicalRecordingMbid,
                  row.provider,
                  row.media_id,
                ) as LibraryFileRow | undefined
              : undefined;
            const trackedVideoExpected = trackedVideo
              ? LibraryFilesService.computeExpectedPath(trackedVideo, cache).expectedPath
              : null;
            if (trackedVideoExpected) {
              return { expectedPath: path.join(path.dirname(trackedVideoExpected), `${path.parse(trackedVideoExpected).name}.${ext}`) };
            }

            // Inline: the file fills this track's regular-video or lyrics slot,
            // so a live cut is named `-video` like any other occupant of it.
            const videoTypeSuffix = resolveVideoTypeSuffix(
              canonicalVideo.title, canonicalVideo.video_variant, "inline",
            );
            // One primary inline file per audio stem + Plex type (e.g. Track-video.mp4).
            // Plex allows a descriptive middle segment for multiples, but the UX is weak
            // and multi-provider offers for the same cut must not litter the album folder.
            // Different type suffixes (-lyrics / -live) still coexist via this key.
            return {
              expectedPath: path.join(audioExpectedDir, `${audioExpectedStem}${videoTypeSuffix}.${ext}`),
            };
          }
        }
        // Fall through: separated video library path.
      }
    }

    const libraryRootKey = resolveExpectedLibraryRootKey(row, cache);
    if (!libraryRootKey) return { expectedPath: null, reason: `unsupported_library_root:${row.library_root}` };

    const libraryRootPath = cache?.libraryRoots[libraryRootKey]
      ?? getCurrentLibraryRootPath(libraryRootKey);

    const naming = cache?.configSnapshot.naming ?? getNamingConfig();
    const metadataConfig = cache?.configSnapshot.metadata ?? getConfigSection("metadata");

    // A per-artist rename hits this for all 200 preview rows with the same
    // artist_id. Cache it (and album metadata below) per preview call — Lidarr's
    // "load once, reuse" pattern — so computeExpectedPath is not an N+1 storm.
    const artist = ((): any => {
      if (cache) {
        const artistKey = String(row.artist_metadata_id);
        if (cache.artists.has(artistKey)) return cache.artists.get(artistKey);
        const resolved = loadArtistNamePath(row.artist_metadata_id);
        cache.artists.set(artistKey, resolved);
        return resolved;
      }
      return loadArtistNamePath(row.artist_metadata_id);
    })();
    const artistName = (artist?.name as string | undefined) || "Unknown Artist";
    const artistMbId = artist?.mbid ? String(artist.mbid) : null;
    const artistFolder = ((): string => {
      const resolveFolder = () => resolveArtistFolderForExpectedPath({
        artistId: row.artist_metadata_id,
        artistName,
        artistMbId,
        existingPath: artist?.path || null,
      });
      if (cache) {
        const key = String(row.artist_metadata_id);
        const hit = cache.artistFolders.get(key);
        if (hit !== undefined) return hit;
        const resolved = resolveFolder();
        cache.artistFolders.set(key, resolved);
        return resolved;
      }
      return resolveFolder();
    })();

    // Provider ids collide across services and entity types. A file row that
    // lacks its provider cannot recover that authority from provider_id alone.
    const resolvedProvider = String(row.provider || "").trim();
    const contextBase: NamingContext = {
      provider: resolvedProvider || null,
      artistName,
      artistId: String(row.artist_metadata_id),
      artistMbId,
    };

    // Videos (do not use album folder). Resolved from the canonical Recordings
    // entity (via getCanonicalVideoMetadataForRow and ProviderVideoMatches),
    // not a provider shadow column.
    if (row.file_type === "video") {
      if (!canonicalVideo) {
        return { expectedPath: null, reason: "video_not_found" };
      }
      const ext = row.extension || path.extname(row.file_path).replace(".", "");
      const videoType = resolveVideoTypeSuffix(canonicalVideo.title, canonicalVideo.video_variant);
      const context: NamingContext = {
        ...contextBase,
        videoTitle: canonicalVideo.title || "Unknown Video",
        videoType,
        trackId: row.media_id != null ? String(row.media_id) : null,
        videoId: row.media_id != null ? String(row.media_id) : null,
        explicit: false,
        quality: row.quality || null,
        codec: row.codec || null,
        bitrate: row.bitrate || null,
        sampleRate: row.sample_rate || null,
        bitDepth: row.bit_depth || null,
        channels: row.channels || null,
      };

      // Separated layout: the naming template owns the Plex type suffix via
      // {Video Type}. Do not append a second suffix after render.
      const fileStem = renderFileStem(naming.video_file, context);
      const fileName = joinCappedFileName(fileStem, ext);

      return {
        expectedPath: path.join(libraryRootPath, artistFolder, fileName),
      };
    }

    if (row.file_type === "video_thumbnail") {
      if (!canonicalVideo) {
        return { expectedPath: null, reason: "video_not_found" };
      }
      const ext = row.extension || "jpg";
      const videoType = resolveVideoTypeSuffix(canonicalVideo.title, canonicalVideo.video_variant);
      const context: NamingContext = {
        ...contextBase,
        videoTitle: canonicalVideo.title || "Unknown Video",
        videoType,
        trackId: row.media_id != null ? String(row.media_id) : null,
        videoId: row.media_id != null ? String(row.media_id) : null,
        explicit: false,
        quality: row.quality || null,
        codec: row.codec || null,
        bitrate: row.bitrate || null,
        sampleRate: row.sample_rate || null,
        bitDepth: row.bit_depth || null,
        channels: row.channels || null,
      };

      // Sidecars must share the video file's stem (including any Plex extras
      // suffix from the template) so Plex/Kodi pair them with the video.
      const fileStem = renderFileStem(naming.video_file, context);
      const fileName = joinCappedFileName(fileStem, ext);

      return {
        expectedPath: path.join(libraryRootPath, artistFolder, fileName),
      };
    }

    if (row.file_type === "nfo" && row.media_id) {
      if (canonicalVideo) {
        const videoType = resolveVideoTypeSuffix(canonicalVideo.title, canonicalVideo.video_variant);
        const context: NamingContext = {
          ...contextBase,
          videoTitle: canonicalVideo.title || "Unknown Video",
          videoType,
          trackId: String(row.media_id),
          videoId: String(row.media_id),
          explicit: false,
          quality: row.quality || null,
          codec: row.codec || null,
          bitrate: row.bitrate || null,
          sampleRate: row.sample_rate || null,
          bitDepth: row.bit_depth || null,
          channels: row.channels || null,
        };
        const fileStem = renderFileStem(naming.video_file, context);
        return { expectedPath: path.join(libraryRootPath, artistFolder, joinCappedFileName(fileStem, ".nfo")) };
      }
    }

    // Album-scoped types (track, lyrics, cover, NFO)
    if (!canonicalIdentity.canonicalReleaseGroupMbid) {
      // Artist-scoped types (artist NFO and artist picture cover)
      if (row.file_type === "nfo") {
        return { expectedPath: path.join(libraryRootPath, artistFolder, "artist.nfo") };
      }

      if (row.file_type === "cover") {
        const name = metadataConfig.artist_picture_name || "folder.jpg";
        return { expectedPath: path.join(libraryRootPath, artistFolder, name) };
      }

      if (row.file_type === "artwork") {
        return { expectedPath: path.join(libraryRootPath, artistFolder, path.basename(row.file_path)) };
      }

      return { expectedPath: null, reason: "missing_album_id" };
    }

    // Canonical-first album naming context. Audio files always carry a canonical
    // release-group identity (the gap-fill guarantees it); we resolve naming from
    // Albums/AlbumEditions via getCanonicalAlbumMetadata rather than ProviderAlbums.
    // Only look up the associated audio track's release group when THIS row does
    // not already carry its own — i.e. for sidecars (nfo/cover/lyrics) that key
    // off a shared media_id. A track row already has canonical_release_group_mbid,
    // so the query would just re-fetch its own RG (the fallback below uses the
    // same value). Skipping it removes one query per track row from the preview.
    const trackedIdentity = (row.provider && row.media_id && !row.canonical_release_group_mbid)
      ? db.prepare(`
          SELECT canonical_release_group_mbid, canonical_release_mbid
          FROM TrackFiles
          WHERE provider = ?
            AND provider_entity_type = 'track'
            AND provider_id = ?
            AND file_type = 'track'
            AND canonical_release_group_mbid IS NOT NULL
          ORDER BY CASE WHEN library_slot = ? THEN 0 ELSE 1 END, id ASC
          LIMIT 1
        `).get(row.provider, row.media_id, row.library_slot || "stereo") as {
          canonical_release_group_mbid: string | null;
          canonical_release_mbid: string | null;
        } | undefined
      : undefined;
    const releaseGroupMbid = trackedIdentity?.canonical_release_group_mbid || canonicalIdentity.canonicalReleaseGroupMbid;
    const canonicalReleaseMbid = trackedIdentity?.canonical_release_mbid || canonicalIdentity.canonicalReleaseMbid;
    const resolveCanonicalAlbum = () => getCanonicalAlbumMetadata({
      canonicalReleaseGroupMbid: releaseGroupMbid,
      canonicalReleaseMbid,
    });
    const canonicalAlbum = ((): ReturnType<typeof getCanonicalAlbumMetadata> => {
      if (!cache) return resolveCanonicalAlbum();
      // Many tracks share one album, so key by rg + release mbid and resolve once.
      const albumKey = `${releaseGroupMbid ?? ""}::${canonicalReleaseMbid ?? ""}`;
      if (cache.albums.has(albumKey)) return cache.albums.get(albumKey) ?? null;
      const resolved = resolveCanonicalAlbum();
      cache.albums.set(albumKey, resolved);
      return resolved;
    })();
    if (!canonicalAlbum) return { expectedPath: null, reason: "album_not_found" };

    const releaseYear = getReleaseYear(canonicalAlbum.releaseDate);
    const albumYear = getReleaseYear(canonicalAlbum.albumReleaseDate || canonicalAlbum.releaseDate);
    const editionYear = getReleaseYear(canonicalAlbum.editionReleaseDate || canonicalAlbum.releaseDate);
    const albumContext: NamingContext = {
      ...contextBase,
      albumId: String(releaseGroupMbid ?? ""),
      albumTitle: canonicalAlbum.title || "Unknown Album",
      albumType: canonicalAlbum.albumType || null,
      albumMbId: canonicalAlbum.albumMbid || releaseGroupMbid || null,
      releaseGroupMbId: canonicalAlbum.releaseGroupMbid || releaseGroupMbid || null,
      albumDisambiguation: canonicalAlbum.disambiguation || null,
      editionTitle: canonicalAlbum.editionTitle || canonicalAlbum.title || "Unknown Album",
      editionDisambiguation: canonicalAlbum.editionDisambiguation || null,
      editionMbId: canonicalAlbum.editionMbid || canonicalReleaseMbid || null,
      releaseMbId: canonicalAlbum.editionMbid || canonicalReleaseMbid || null,
      albumYear,
      editionYear,
      releaseYear,
      explicit: false,
    };

    const pickTrackTemplate = (numVolumes: number) =>
      numVolumes > 1 ? naming.album_track_path_multi : naming.album_track_path_single;

    const deriveAlbumDirRelativeFromTemplate = (trackTemplate: string) => {
      const templateSegments = (trackTemplate || "").split(/[\\/]+/g).filter(Boolean);
      const templateDirSegments = templateSegments.slice(0, -1);
      const volumeDirIndex = templateDirSegments.findIndex((seg) => /\{[^}]*?(?:volumeNumber|medium)/i.test(seg));

      const renderedTrackPath = renderRelativePath(trackTemplate, {
        ...albumContext,
        originalFileName: path.parse(String(row.file_path || "")).name,
        originalTitle: path.parse(String(row.file_path || "")).name,
        ...cachedMediumNaming(cache, canonicalIdentity.canonicalReleaseMbid, 1),
        trackTitle: "Track",
        trackNumber: 1,
        volumeNumber: 1,
      });
      const renderedSegments = renderedTrackPath.split(/[\\/]+/g).filter(Boolean);
      const dirSegments = renderedSegments.slice(0, -1);

      if (dirSegments.length === 0) return "";
      if (volumeDirIndex >= 0) return volumeDirIndex > 0 ? path.join(...dirSegments.slice(0, volumeDirIndex)) : "";
      return path.join(...dirSegments);
    };

    const trackTemplateForAlbum = pickTrackTemplate(Number(canonicalAlbum.volumeCount || 1));
    // The album directory is identical for every track on the album, but it is
    // rendered from the naming template (regex-heavy). Cache the rendered relative
    // dir by release group so a 12-track album renders it once, not 12 times —
    // this (plus the artist-folder cache above) is the bulk of the rename cost.
    const albumDirRelative = ((): string => {
      if (cache && releaseGroupMbid) {
        // A batch can span artists, providers, and stereo/spatial editions.
        // Preserve uncached rendering semantics even when custom album folders
        // consume provider or artist tokens by keying every album-level input.
        const key = JSON.stringify([
          releaseGroupMbid,
          canonicalReleaseMbid ?? null,
          resolvedProvider || null,
          artistName,
          String(row.artist_metadata_id),
          artistMbId,
          canonicalAlbum.title || "Unknown Album",
          canonicalAlbum.albumType || null,
          canonicalAlbum.albumMbid || releaseGroupMbid,
          releaseYear,
          Number(canonicalAlbum.volumeCount || 1),
          trackTemplateForAlbum,
        ]);
        const hit = cache.albumDirs.get(key);
        if (hit !== undefined) return hit;
        const resolved = deriveAlbumDirRelativeFromTemplate(trackTemplateForAlbum);
        cache.albumDirs.set(key, resolved);
        return resolved;
      }
      return deriveAlbumDirRelativeFromTemplate(trackTemplateForAlbum);
    })();
    const albumDir = path.join(libraryRootPath, artistFolder, albumDirRelative);

    if (row.file_type === "artwork") {
      return { expectedPath: path.join(albumDir, path.basename(row.file_path)) };
    }

    if (row.file_type === "cover") {
      const name = metadataConfig.album_cover_name || "cover.jpg";
      return { expectedPath: path.join(albumDir, name) };
    }

    if (row.file_type === "video_cover") {
      const coverName = metadataConfig.album_cover_name || "cover.jpg";
      const videoCoverName = `${path.parse(coverName).name}.mp4`;
      return { expectedPath: path.join(albumDir, videoCoverName) };
    }

    if (row.file_type === "nfo" && !row.media_id) {
      return { expectedPath: path.join(albumDir, "album.nfo") };
    }

    if (row.file_type === "track") {
      if (!row.media_id && !canonicalIdentity.canonicalTrackMbid) return { expectedPath: null, reason: "missing_media_id" };
      const trackMbidKey = String(canonicalIdentity.canonicalTrackMbid || "").trim();
      const canonicalTrack = (cache && trackMbidKey && cache.trackMeta.has(trackMbidKey))
        ? cache.trackMeta.get(trackMbidKey)!
        : getCanonicalTrackMetadata(canonicalIdentity.canonicalTrackMbid);
      if (!canonicalTrack) return { expectedPath: null, reason: "track_not_found" };

      const artistMbidKey = String(canonicalTrack.recording_artist_mbid || "").trim();
      const trackArtist = artistMbidKey
        ? ((cache && cache.artistMeta.has(artistMbidKey))
            ? cache.artistMeta.get(artistMbidKey)
            : (db.prepare("SELECT name, mbid FROM ArtistMetadata WHERE mbid = ?").get(canonicalTrack.recording_artist_mbid) as any))
        : null;

      const ext = row.extension || path.extname(row.file_path).replace(".", "");
      // canonicalTrack already carries title/position/medium_position (same columns
      // getCanonicalTrackPosition would re-query), so derive the position in memory
      // and skip a per-track query.
      const canonicalPosition = (canonicalTrack && Number(canonicalTrack.position || 0))
        ? {
            trackMbid: canonicalTrack.mbid,
            title: canonicalTrack.title,
            trackNumber: Number(canonicalTrack.position),
            volumeNumber: Number(canonicalTrack.medium_position || 1),
          }
        : null;
      const trackContext: NamingContext = {
        ...albumContext,
        originalFileName: path.parse(String(row.file_path || "")).name,
        originalTitle: path.parse(String(row.file_path || "")).name,
        ...cachedMediumNaming(cache, canonicalIdentity.canonicalReleaseMbid, canonicalPosition?.volumeNumber ?? canonicalTrack?.medium_position),
        trackTitle: canonicalPosition?.title || canonicalTrack?.title || canonicalTrack?.recording_title || "Unknown Track",
        trackId: String(row.media_id ?? canonicalTrack?.mbid ?? ""),
        trackMbId: canonicalTrack?.mbid || null,
        explicit: false,
        trackArtistName: (trackArtist?.name as string | undefined) || artistName,
        trackArtistMbId: trackArtist?.mbid ? String(trackArtist.mbid) : artistMbId,
        trackNumber: canonicalPosition?.trackNumber ?? canonicalTrack?.position,
        volumeNumber: canonicalPosition?.volumeNumber ?? canonicalTrack?.medium_position,
        // Quality metadata from TrackFiles
        quality: row.quality || null,
        codec: row.codec || null,
        bitrate: row.bitrate || null,
        sampleRate: row.sample_rate || null,
        bitDepth: row.bit_depth || null,
        channels: row.channels || null,
      };

      const trackTemplate = pickTrackTemplate(Number(canonicalAlbum.volumeCount || 1));
      const renderedTrackPath = renderRelativePath(trackTemplate, trackContext);
      const baseExpectedPath = path.join(libraryRootPath, artistFolder, joinCappedFileName(renderedTrackPath, ext));
      const relativeTrackPath = renderAudioRelativePathForLibrary({
        relativePath: renderedTrackPath,
        quality: row.quality,
        musicRoot: cache?.libraryRoots.music ?? getCurrentLibraryRootPath("music"),
        spatialRoot: cache?.libraryRoots.spatial ?? getCurrentLibraryRootPath("spatial"),
        mustDisambiguate: mustDisambiguateTrackPath(baseExpectedPath, row.id, cache),
      });
      const fileName = joinCappedFileName(relativeTrackPath, ext);

      return {
        expectedPath: path.join(libraryRootPath, artistFolder, fileName),
      };
    }

    if (row.file_type === "lyrics") {
      if (!row.media_id && !canonicalIdentity.canonicalTrackMbid) return { expectedPath: null, reason: "missing_media_id" };
      const slot = row.library_slot || "stereo";
      // Prefer an exact provider_id match so a radio-edit lyric does not bind to
      // an extended cut that shares a remapped canonical_track_mbid (OR + ORDER
      // BY id ASC previously preferred the wrong TrackFile).
      const trackFileByProvider = row.provider && row.media_id
        ? db.prepare(`
            SELECT id, artist_metadata_id, NULL AS album_id, provider_id AS media_id,
                   canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
                   canonical_track_mbid, canonical_recording_mbid,
                   file_path, relative_path, library_root, file_type, extension,
                   library_slot, provider, provider_entity_type, provider_id,
                   quality, codec, bitrate, sample_rate, bit_depth, channels
            FROM TrackFiles
            WHERE provider = ?
              AND provider_entity_type = 'track'
              AND provider_id IS NOT NULL
              AND CAST(provider_id AS TEXT) = CAST(? AS TEXT)
              AND file_type = 'track'
              AND library_slot = ?
            ORDER BY id ASC
            LIMIT 1
          `).get(row.provider, String(row.media_id), slot) as LibraryFileRow | undefined
        : undefined;
      const trackFileByCanonical = !trackFileByProvider && canonicalIdentity.canonicalTrackMbid
        ? db.prepare(`
            SELECT id, artist_metadata_id, NULL AS album_id, provider_id AS media_id,
                   canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
                   canonical_track_mbid, canonical_recording_mbid,
                   file_path, relative_path, library_root, file_type, extension,
                   library_slot, provider, provider_entity_type, provider_id,
                   quality, codec, bitrate, sample_rate, bit_depth, channels
            FROM TrackFiles
            WHERE canonical_track_mbid IS NOT NULL
              AND canonical_track_mbid = ?
              AND file_type = 'track'
              AND library_slot = ?
            ORDER BY id ASC
            LIMIT 1
          `).get(canonicalIdentity.canonicalTrackMbid, slot) as LibraryFileRow | undefined
        : undefined;
      const trackFile = trackFileByProvider || trackFileByCanonical
        || (row.provider && row.media_id
          ? db.prepare(`
              SELECT id, artist_metadata_id, NULL AS album_id, provider_id AS media_id,
                     canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid,
                     canonical_track_mbid, canonical_recording_mbid,
                     file_path, relative_path, library_root, file_type, extension,
                     library_slot, provider, provider_entity_type, provider_id,
                     quality, codec, bitrate, sample_rate, bit_depth, channels
              FROM TrackFiles
              WHERE provider = ?
                AND provider_entity_type = 'track'
                AND provider_id IS NOT NULL
                AND CAST(provider_id AS TEXT) = CAST(? AS TEXT)
                AND file_type = 'track'
              ORDER BY id ASC
              LIMIT 1
            `).get(row.provider, String(row.media_id)) as LibraryFileRow | undefined
          : undefined);

      // Lidarr-style: lyrics follow their linked audio file's stem.
      if (trackFile) {
        const audioExpected = LibraryFilesService.computeExpectedPath(trackFile, cache).expectedPath
          || resolveStoredLibraryPath({
            filePath: trackFile.file_path,
            libraryRoot: trackFile.library_root,
            relativePath: trackFile.relative_path,
          });
        if (audioExpected) {
          const lyricExtension = String(row.extension || "lrc").toLowerCase() === "txt" ? ".txt" : ".lrc";
          return {
            expectedPath: audioExpected.replace(new RegExp(`${path.extname(audioExpected).replace(".", "\\.")}$`), lyricExtension),
          };
        }
      }

      const canonicalTrack = getCanonicalTrackMetadata(
        trackFile?.canonical_track_mbid || canonicalIdentity.canonicalTrackMbid,
      );
      if (!canonicalTrack) return { expectedPath: null, reason: "track_not_found" };

      const trackArtist = canonicalTrack.recording_artist_mbid
        ? (db.prepare("SELECT name, mbid FROM ArtistMetadata WHERE mbid = ?").get(canonicalTrack.recording_artist_mbid) as any)
        : null;

      const ext = (trackFile?.extension as string | undefined) || "flac";
      const positionMbid = trackFile?.canonical_track_mbid || canonicalIdentity.canonicalTrackMbid;
      const canonicalPosition = getCanonicalTrackPosition(positionMbid);
      const trackContext: NamingContext = {
        ...albumContext,
        originalFileName: path.parse(String(row.file_path || "")).name,
        originalTitle: path.parse(String(row.file_path || "")).name,
        ...cachedMediumNaming(cache, canonicalIdentity.canonicalReleaseMbid, canonicalPosition?.volumeNumber ?? canonicalTrack?.medium_position),
        trackTitle: canonicalPosition?.title || canonicalTrack?.title || canonicalTrack?.recording_title || "Unknown Track",
        trackId: String(row.media_id ?? canonicalTrack?.mbid ?? ""),
        trackMbId: canonicalTrack?.mbid || null,
        explicit: false,
        trackArtistName: (trackArtist?.name as string | undefined) || artistName,
        trackArtistMbId: trackArtist?.mbid ? String(trackArtist.mbid) : artistMbId,
        trackNumber: canonicalPosition?.trackNumber ?? canonicalTrack?.position,
        volumeNumber: canonicalPosition?.volumeNumber ?? canonicalTrack?.medium_position,
        // Quality metadata from TrackFiles
        quality: row.quality || null,
        codec: row.codec || null,
        bitrate: row.bitrate || null,
        sampleRate: row.sample_rate || null,
        bitDepth: row.bit_depth || null,
        channels: row.channels || null,
      };

      const trackTemplate = pickTrackTemplate(Number(canonicalAlbum.volumeCount || 1));
      const relativeTrackPath = renderAudioRelativePathForLibrary({
        relativePath: renderRelativePath(trackTemplate, trackContext),
        quality: row.quality,
        musicRoot: cache?.libraryRoots.music ?? getCurrentLibraryRootPath("music"),
        spatialRoot: cache?.libraryRoots.spatial ?? getCurrentLibraryRootPath("spatial"),
      });
      const trackPath = path.join(libraryRootPath, artistFolder, joinCappedFileName(relativeTrackPath, ext));
      const lyricExtension = String(row.extension || "lrc").toLowerCase() === "txt" ? ".txt" : ".lrc";
      const lyricPath = trackPath.replace(new RegExp(`${path.extname(trackPath)}$`), lyricExtension);
      return { expectedPath: lyricPath };
    }

    return { expectedPath: null, reason: `unsupported_file_type:${row.file_type}` };
  }

  private static getSidecarIdentity(
    tableName: "MetadataFiles" | "LyricFiles" | "ExtraFiles",
    params: {
      artistId: string;
      albumId?: string | null;
      mediaId?: string | null;
      fileType: string;
      libraryRoot?: string | null;
      librarySlot?: string | null;
      provider?: string | null;
      providerEntityType?: string | null;
      providerId?: string | null;
    }
  ): { sql: string; values: Array<string | null> } | null {
    const {
      artistId,
      albumId,
      mediaId,
      fileType,
      librarySlot,
      provider,
      providerEntityType,
      providerId,
      libraryRoot,
    } = params;
    const slotValue = librarySlot || "stereo";
    const exactProviderClause = provider && providerEntityType && providerId
      ? " OR (provider = ? AND provider_entity_type = ? AND provider_id = ?)"
      : "";
    const exactProviderValues = provider && providerEntityType && providerId
      ? [provider, providerEntityType, providerId]
      : [];
    const rootClause = libraryRoot ? " AND library_root = ?" : "";
    const rootValues = libraryRoot ? [libraryRoot] : [];

    if (mediaId) {
      if (tableName === "LyricFiles") {
        return {
          sql: `(canonical_track_mbid = ? OR canonical_recording_mbid = ?${exactProviderClause}) AND library_slot = ?${rootClause}`,
          values: [mediaId, mediaId, ...exactProviderValues, slotValue, ...rootValues],
        };
      } else {
        return {
          sql: `(canonical_track_mbid = ? OR canonical_recording_mbid = ?${exactProviderClause}) AND file_type = ? AND library_slot = ?${rootClause}`,
          values: [mediaId, mediaId, ...exactProviderValues, fileType, slotValue, ...rootValues],
        };
      }
    }

    if (albumId && !mediaId) {
      if (tableName === "LyricFiles") {
        return {
          sql: `(canonical_release_group_mbid = ? OR canonical_release_mbid = ?${exactProviderClause}) AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL AND library_slot = ?${rootClause}`,
          values: [albumId, albumId, ...exactProviderValues, slotValue, ...rootValues],
        };
      } else {
        return {
          sql: `(canonical_release_group_mbid = ? OR canonical_release_mbid = ?${exactProviderClause}) AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL AND file_type = ? AND library_slot = ?${rootClause}`,
          values: [albumId, albumId, ...exactProviderValues, fileType, slotValue, ...rootValues],
        };
      }
    }

    if (!albumId && !mediaId && provider && providerEntityType && providerId) {
      if (tableName === "LyricFiles") {
        return {
          sql: `provider = ? AND provider_entity_type = ? AND provider_id = ? AND library_slot = ?${rootClause}`,
          values: [provider, providerEntityType, providerId, slotValue, ...rootValues],
        };
      }
      return {
        sql: `provider = ? AND provider_entity_type = ? AND provider_id = ? AND file_type = ? AND library_slot = ?${rootClause}`,
        values: [provider, providerEntityType, providerId, fileType, slotValue, ...rootValues],
      };
    }

    if (!albumId && !mediaId) {
      if (tableName === "LyricFiles") {
        return {
          sql: `artist_id = ? AND canonical_release_group_mbid IS NULL AND canonical_release_mbid IS NULL AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL AND provider_id IS NULL AND library_slot = ?${rootClause}`,
          values: [artistId, slotValue, ...rootValues],
        };
      } else {
        return {
          sql: `artist_id = ? AND canonical_release_group_mbid IS NULL AND canonical_release_mbid IS NULL AND canonical_track_mbid IS NULL AND canonical_recording_mbid IS NULL AND provider_id IS NULL AND file_type = ? AND library_slot = ?${rootClause}`,
          values: [artistId, fileType, slotValue, ...rootValues],
        };
      }
    }

    return null;
  }

  static findTrackedAssetRecordId(params: {
    artistId: string;
    albumId?: string | null;
    mediaId?: string | null;
    fileType: string;
    libraryRoot?: string | null;
    preferredPath?: string | null;
    librarySlot?: string | null;
    provider?: string | null;
    providerEntityType?: string | null;
    providerId?: string | null;
  }): number | null {
    const tableName = isLyricExtraFileType(params.fileType) ? "LyricFiles" :
                      isMetadataExtraFileType(params.fileType) ? "MetadataFiles" : "ExtraFiles";

    const identity = this.getSidecarIdentity(tableName, params);
    if (!identity) {
      return null;
    }

    const row = db.prepare(`
      SELECT id
      FROM ${tableName}
      WHERE ${identity.sql}
      ORDER BY CASE WHEN file_path = ? THEN 0 ELSE 1 END, last_updated DESC, id DESC
      LIMIT 1
    `).get(...identity.values, params.preferredPath || "") as { id: number } | undefined;

    return row?.id ?? null;
  }

  private static buildExtraFileInput(
    params: Omit<LibraryFileUpsertParams, "fileStat">,
    identity: ReturnType<typeof resolveLibraryFileIdentity>,
    libraryId: number | null,
  ) {
    return {
      // Sidecar tables keep TEXT artist_id as the MusicBrainz mbid.
      artistId: resolveArtistMbid(String(params.artistId)) ?? String(params.artistId),
      libraryId,
      albumId: params.albumId || null,
      mediaId: params.mediaId || null,
      trackFileId: params.trackFileId || null,
      filePath: params.filePath,
      libraryRoot: params.libraryRoot,
      fileType: params.fileType,
      provider: identity.provider,
      providerEntityType: identity.providerEntityType,
      providerId: identity.providerId,
      librarySlot: identity.librarySlot,
      quality: params.quality || null,
      expectedPath: params.expectedPath || params.filePath,
      canonicalArtistMbid: identity.canonicalArtistMbid,
      canonicalReleaseGroupMbid: identity.canonicalReleaseGroupMbid,
      canonicalReleaseMbid: identity.canonicalReleaseMbid,
      canonicalTrackMbid: identity.canonicalTrackMbid,
      canonicalRecordingMbid: identity.canonicalRecordingMbid,
    };
  }

  static findUnchangedTrackedAssetId(params: Omit<LibraryFileUpsertParams, "fileStat">): number | null {
    if (!isExtraFileType(params.fileType)) return null;
    const ownershipRoot = resolveLibraryRootPath(params.libraryRoot, params.filePath) ?? params.libraryRoot;
    if (!resolvedPathIsInsideRoot(params.filePath, ownershipRoot)
      || (params.expectedPath && !resolvedPathIsInsideRoot(params.expectedPath, ownershipRoot))) return null;
    const identity = resolveLibraryFileIdentity(params);
    const targetRoot = normalizeComparablePath(params.libraryRoot);
    const owners = (db.prepare("SELECT id, root_path FROM Libraries WHERE enabled = 1").all() as Array<{ id: number; root_path: string }>)
      .filter(row => normalizeComparablePath(row.root_path) === targetRoot);
    const requestedId = params.libraryId == null ? null : Number(params.libraryId);
    const libraryId = owners.some(row => row.id === requestedId) ? requestedId : owners.length === 1 ? owners[0].id : null;
    const input = this.buildExtraFileInput(params, identity, libraryId);
    if (isLyricExtraFileType(params.fileType)) {
      return ExtraFileService.findUnchangedRecordId("LyricFiles", input, { quality: params.quality || null });
    }
    if (isMetadataExtraFileType(params.fileType)) {
      return ExtraFileService.findUnchangedRecordId("MetadataFiles", input, {
        consumer: "Discogenius", type: getMetadataType(input), file_type: params.fileType,
      });
    }
    return ExtraFileService.findUnchangedRecordId("ExtraFiles", input, { file_type: params.fileType });
  }

  private static upsertExtraFileRecord(
    params: LibraryFileUpsertParams,
    identity: ReturnType<typeof resolveLibraryFileIdentity>,
    libraryId: number | null,
  ): void {
    if (!isExtraFileType(params.fileType)) return;
    const input = this.buildExtraFileInput(params, identity, libraryId);

    if (isLyricExtraFileType(params.fileType)) {
      LyricFileService.upsert(input);
      return;
    }

    if (isMetadataExtraFileType(params.fileType)) {
      MetadataFileService.upsert(input);
      return;
    }

    ExtraFileService.upsert(input);
  }

  /**
   * The ProviderItems row a file's bytes came from, or null when it is not
   * (yet) known. Identity is the full (provider, entity_type, provider_id)
   * triple; a bare provider_id is never an identity.
   */
  private static resolveSourceProviderItemId(
    provider: string | null | undefined,
    entityType: string | null,
    providerId: string | null,
  ): number | null {
    const providerKey = String(provider ?? "").trim();
    if (!providerKey || !providerId) return null;
    if (entityType !== "track" && entityType !== "video") return null;
    const row = db.prepare(`
      SELECT id FROM ProviderItems
      WHERE provider = ? AND entity_type = ? AND provider_id = ?
    `).get(providerKey, entityType, providerId) as { id: number } | undefined;
    return row?.id ?? null;
  }

  static upsertLibraryFile(params: LibraryFileUpsertParams) {
    const ownershipRoot = resolveLibraryRootPath(params.libraryRoot, params.filePath)
      ?? params.libraryRoot;
    if (!resolvedPathIsInsideRoot(params.filePath, ownershipRoot)) {
      throw new Error(
        `Cannot persist ${params.filePath}: path is outside the library root ${ownershipRoot}`,
      );
    }
    if (
      params.expectedPath
      && !resolvedPathIsInsideRoot(params.expectedPath, ownershipRoot)
    ) {
      throw new Error(
        `Cannot persist expected path ${params.expectedPath}: path is outside the library root ${ownershipRoot}`,
      );
    }
    if (!String(params.artistId || "").trim()) {
      throw new Error(`Cannot persist ${params.filePath}: artist id is required`);
    }
    const artistMetadataId = requireArtistMetadataId(params.artistId);

    const relativePath = path.relative(params.libraryRoot, params.filePath);
    const filename = path.basename(params.filePath);
    const extension = path.extname(params.filePath).replace(".", "");
    const existingPathRow = db.prepare(`
      SELECT id, library_id, artist_metadata_id, NULL AS album_id, provider_id AS media_id, file_path, relative_path, library_root, file_type, quality
      FROM TrackFiles
      WHERE file_path = ?
      LIMIT 1
    `).get(params.filePath) as ExistingLibraryFileIdentity | undefined;

    const expectedPath = params.expectedPath || params.filePath;
    const canonicalIdentity = resolveLibraryFileIdentity(params);
    const catalogIds = db.prepare(`
      SELECT
        (SELECT id FROM Albums WHERE mbid = ?) AS release_group_id,
        (SELECT id FROM AlbumEditions WHERE mbid = ?) AS album_edition_id,
        (SELECT id FROM Tracks WHERE mbid = ?) AS track_id,
        (SELECT id FROM Recordings WHERE mbid = ?) AS recording_id
    `).get(
      canonicalIdentity.canonicalReleaseGroupMbid,
      canonicalIdentity.canonicalReleaseMbid,
      canonicalIdentity.canonicalTrackMbid,
      canonicalIdentity.canonicalRecordingMbid,
    ) as {
      release_group_id: number | null;
      album_edition_id: number | null;
      track_id: number | null;
      recording_id: number | null;
    };
    const targetRoot = normalizeComparablePath(params.libraryRoot);
    const matchingLibraries = (db.prepare(`
      SELECT id, root_path
      FROM Libraries
      WHERE enabled = 1
      ORDER BY id
    `).all() as Array<{ id: number; root_path: string }>).filter((library) =>
      normalizeComparablePath(library.root_path) === targetRoot
    );
    const requestedLibraryId = params.libraryId == null ? null : Number(params.libraryId);
    /**
     * The library that owns the root the file is actually in wins.
     *
     * A Library is a root plus a quality profile, so "which library" and "which
     * directory" are one fact. The organizer decides the destination root from
     * the resolved audio slot (spatial audio goes to the spatial root) while the
     * library id travels separately on the download job, and the two disagree
     * whenever a plan queued against the stereo library delivers spatial audio.
     * That threw "Library 1 does not own root /library/spatial-music" and failed
     * the import outright.
     *
     * Deferring to the requested id instead would be worse: the file is on disk
     * under a root, and a row claiming it belongs to a library whose root it is
     * not under is simply wrong. Where no library owns the root at all there is
     * nothing to defer to, and the id is left unset rather than invented.
     */
    const ownerOfRoot = matchingLibraries.length === 1 ? matchingLibraries[0].id : null;
    const requestedOwnsRoot = requestedLibraryId != null
      && matchingLibraries.some((library) => library.id === requestedLibraryId);
    if (requestedLibraryId != null && !requestedOwnsRoot && ownerOfRoot != null) {
      console.warn(
        `[LibraryFiles] ${params.filePath} is under ${params.libraryRoot}, which belongs to library `
        + `${ownerOfRoot}, not the requested library ${requestedLibraryId}; recording it under ${ownerOfRoot}.`,
      );
    }
    const libraryId = requestedOwnsRoot ? requestedLibraryId : ownerOfRoot;
    const fileClass = params.fileClass
      ?? (params.fileType === "track" ? "audio" : params.fileType === "video" ? "video" : null);

    if (this.isTrackedAssetFileType(params.fileType)) {
      const tableName = isLyricExtraFileType(params.fileType) ? "LyricFiles" :
                        isMetadataExtraFileType(params.fileType) ? "MetadataFiles" : "ExtraFiles";
      const selectQuality = tableName === "LyricFiles" ? "Quality" : "NULL AS Quality";

      const existingSidecarRow = db.prepare(`
        SELECT id, file_path, library_root, relative_path, ${selectQuality}
        FROM ${tableName}
        WHERE file_path = ?
        LIMIT 1
      `).get(params.filePath) as { id: number; file_path: string; library_root: string; relative_path: string; Quality?: string | null } | undefined;

      this.upsertExtraFileRecord(params, canonicalIdentity, libraryId);
      const insertedId = ExtraFileService.findIdByPath(tableName, params.filePath) || 0;
      if (params.fileType === "cover" && insertedId > 0) {
        linkCachedMediaCoverSidecar({ entityId: canonicalIdentity.canonicalReleaseGroupMbid, coverEntity: "Album", outputPath: params.filePath, metadataFileId: insertedId });
        linkCachedMediaCoverSidecar({ entityId: canonicalIdentity.canonicalReleaseMbid, coverEntity: "Edition", outputPath: params.filePath, metadataFileId: insertedId });
        if (!canonicalIdentity.canonicalReleaseGroupMbid && !canonicalIdentity.canonicalReleaseMbid) {
          linkCachedMediaCoverSidecar({ entityId: canonicalIdentity.canonicalArtistMbid, coverEntity: "Artist", coverTypes: ["poster", "headshot"], outputPath: params.filePath, metadataFileId: insertedId });
        }
      }
      if (params.fileType === "video_thumbnail" && insertedId > 0 && canonicalIdentity.canonicalRecordingMbid) {
        const video = db.prepare("SELECT id FROM Recordings WHERE mbid = ? AND is_video = 1").get(canonicalIdentity.canonicalRecordingMbid) as { id: number } | undefined;
        if (video) linkCachedMediaCoverSidecar({ entityId: video.id, coverEntity: "Video", outputPath: params.filePath, metadataFileId: insertedId });
      }

      if (params.removeFromUnmapped !== false) {
        db.prepare("DELETE FROM UnmappedFiles WHERE file_path = ?").run(params.filePath);
      }

      this.enforceTrackedAssetIdentity({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId || null,
        fileType: params.fileType,
        libraryRoot: params.libraryRoot,
        librarySlot: canonicalIdentity.librarySlot,
        provider: canonicalIdentity.provider,
        providerEntityType: canonicalIdentity.providerEntityType,
        providerId: canonicalIdentity.providerId,
      });

      if (!existingSidecarRow) {
        this.emitFileAdded({
          libraryFileId: insertedId || null,
          artistId: params.artistId,
          albumId: params.albumId || null,
          mediaId: params.mediaId || null,
          fileType: params.fileType,
          filePath: params.filePath,
          libraryRoot: params.libraryRoot,
          quality: params.quality || null,
        });
      } else if (
        normalizeResolvedPath(existingSidecarRow.file_path) !== normalizeResolvedPath(params.filePath) ||
        (existingSidecarRow.Quality ?? null) !== (params.quality ?? null)
      ) {
        this.emitFileUpgraded({
          libraryFileId: insertedId,
          artistId: params.artistId,
          albumId: params.albumId || null,
          mediaId: params.mediaId || null,
          fileType: params.fileType,
          filePath: params.filePath,
          libraryRoot: params.libraryRoot,
          quality: params.quality || null,
          previousPath: existingSidecarRow.file_path,
          previousQuality: existingSidecarRow.Quality || null,
        });
      }

      return insertedId;
    }

    const fileSize = params.fileStat?.size ?? null;
    const modifiedAt = params.fileStat?.modifiedAt ?? null;

    if (libraryId == null) {
      const reason = matchingLibraries.length === 0
        ? "no enabled library matches the requested root"
        : "multiple enabled libraries share the requested root";
      throw new Error(
        `Cannot assign playable file ${params.filePath}: ${reason}; provide libraryId`,
      );
    }

    if (
      existingPathRow?.library_id != null
      && existingPathRow.library_id !== libraryId
    ) {
      throw new Error(
        `Playable file ${params.filePath} already belongs to library ${existingPathRow.library_id}`,
      );
    }

    // A provider resource can be downloaded into several edition folders.
    // Physical file identity is the unique path, not its source provider ID.
    // Retiring or moving an existing file requires an explicit file operation.

    if (this.isTrackedAssetFileType(params.fileType)) {
      const existingTrackedAssetId = this.findTrackedAssetRecordId({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId || null,
        fileType: params.fileType,
        libraryRoot: params.libraryRoot,
        preferredPath: params.filePath,
        librarySlot: canonicalIdentity.librarySlot,
        provider: canonicalIdentity.provider,
        providerEntityType: canonicalIdentity.providerEntityType,
        providerId: canonicalIdentity.providerId,
      });

      if (existingTrackedAssetId !== null) {
        const existingTrackedAsset = db.prepare(`
          SELECT id, artist_metadata_id, NULL AS album_id, provider_id AS media_id, file_path, relative_path, library_root, file_type, quality
          FROM TrackFiles
          WHERE id = ?
          LIMIT 1
        `).get(existingTrackedAssetId) as ExistingLibraryFileIdentity | undefined;
        const rowToUpdate = existingPathRow && existingPathRow.id !== existingTrackedAssetId
          ? existingPathRow
          : existingTrackedAsset;

        if (!rowToUpdate) {
          return existingTrackedAssetId;
        }

        if (rowToUpdate.id !== existingTrackedAssetId) {
          db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(existingTrackedAssetId);
        }

        db.prepare(`
          UPDATE TrackFiles
          SET artist_metadata_id = ?,
              release_group_id = COALESCE(?, release_group_id),
              album_edition_id = COALESCE(?, album_edition_id),
              track_id = COALESCE(?, track_id),
              recording_id = COALESCE(?, recording_id),
              canonical_artist_mbid = COALESCE(?, canonical_artist_mbid),
              canonical_release_group_mbid = COALESCE(?, canonical_release_group_mbid),
              canonical_release_mbid = COALESCE(?, canonical_release_mbid),
              canonical_track_mbid = COALESCE(?, canonical_track_mbid),
              canonical_recording_mbid = COALESCE(?, canonical_recording_mbid),
              provider = COALESCE(?, provider),
              provider_entity_type = COALESCE(?, provider_entity_type),
              provider_id = COALESCE(?, provider_id),
              library_slot = COALESCE(?, library_slot),
              file_path = ?,
              relative_path = ?,
              library_root = ?,
              filename = ?,
              extension = ?,
              file_size = ?,
              file_type = ?,
              quality = ?,
              naming_template = COALESCE(?, naming_template),
              expected_path = ?,
              needs_rename = CASE WHEN ? IS NOT NULL AND ? != ? THEN 1 ELSE 0 END,
              modified_at = ?,
              verified_at = CURRENT_TIMESTAMP,
              bit_depth = COALESCE(?, bit_depth),
              sample_rate = COALESCE(?, sample_rate),
              bitrate = COALESCE(?, bitrate),
              codec = COALESCE(?, codec),
              video_codec = COALESCE(?, video_codec),
              channels = COALESCE(?, channels),
              width = COALESCE(?, width),
              height = COALESCE(?, height),
              duration = COALESCE(?, duration),
              fingerprint = COALESCE(?, fingerprint),
              file_hash = COALESCE(?, file_hash),
              replaygain_track_gain = COALESCE(?, replaygain_track_gain),
              replaygain_track_peak = COALESCE(?, replaygain_track_peak),
              replaygain_album_gain = COALESCE(?, replaygain_album_gain),
              replaygain_album_peak = COALESCE(?, replaygain_album_peak),
              flac_level8_checked = COALESCE(?, flac_level8_checked),
              -- Import replaces bytes when the size changes, or when the same
              -- path has a new mtime. A rename keeps the size and the path's
              -- mtime, so the managed-tag fingerprint stays valid.
              managed_tag_fingerprint = COALESCE(?, CASE
                WHEN file_size IS NOT NULL AND ? IS NOT NULL AND file_size != ? THEN NULL
                WHEN file_path = ? AND modified_at IS NOT NULL AND ? IS NOT NULL AND modified_at != ? THEN NULL
                ELSE managed_tag_fingerprint
              END)
          WHERE id = ?
        `).run(
          artistMetadataId,
          catalogIds.release_group_id,
          catalogIds.album_edition_id,
          catalogIds.track_id,
          catalogIds.recording_id,
          canonicalIdentity.canonicalArtistMbid,
          canonicalIdentity.canonicalReleaseGroupMbid,
          canonicalIdentity.canonicalReleaseMbid,
          canonicalIdentity.canonicalTrackMbid,
          canonicalIdentity.canonicalRecordingMbid,
          canonicalIdentity.provider,
          canonicalIdentity.providerEntityType,
          canonicalIdentity.providerId,
          canonicalIdentity.librarySlot,
          params.filePath,
          relativePath,
          params.libraryRoot,
          filename,
          extension,
          fileSize,
          params.fileType,
          params.quality || null,
          params.namingTemplate || null,
          expectedPath,
          expectedPath,
          expectedPath,
          params.filePath,
          modifiedAt,
          params.bitDepth || null,
          params.sampleRate || null,
          params.bitrate || null,
          params.codec || null,
          params.videoCodec || null,
          params.channels || null,
          params.width || null,
          params.height || null,
          params.duration || null,
          params.fingerprint || null,
          params.fileHash ?? null,
          params.replaygainTrackGain ?? null,
          params.replaygainTrackPeak ?? null,
          params.replaygainAlbumGain ?? null,
          params.replaygainAlbumPeak ?? null,
          params.flacLevel8Checked ?? null,
          params.managedTagFingerprint ?? null,
          fileSize,
          fileSize,
          params.filePath,
          modifiedAt,
          modifiedAt,
          rowToUpdate.id,
        );

        if (params.removeFromUnmapped !== false) {
          db.prepare("DELETE FROM UnmappedFiles WHERE file_path = ?").run(params.filePath);
        }

        this.enforceTrackedAssetIdentity({
          artistId: params.artistId,
          albumId: params.albumId || null,
          mediaId: params.mediaId || null,
          fileType: params.fileType,
          libraryRoot: params.libraryRoot,
          librarySlot: canonicalIdentity.librarySlot,
          provider: canonicalIdentity.provider,
          providerEntityType: canonicalIdentity.providerEntityType,
          providerId: canonicalIdentity.providerId,
        });

        if (
          rowToUpdate
          && hasMeaningfulLibraryFileChange(rowToUpdate, {
            artistId: params.artistId,
            albumId: params.albumId || null,
            mediaId: params.mediaId || null,
            filePath: params.filePath,
            relativePath,
            libraryRoot: params.libraryRoot,
            fileType: params.fileType,
            quality: params.quality || null,
          })
        ) {
          this.emitFileUpgraded({
            libraryFileId: rowToUpdate.id,
            artistId: params.artistId,
            albumId: params.albumId || null,
            mediaId: params.mediaId || null,
            fileType: params.fileType,
            filePath: params.filePath,
            libraryRoot: params.libraryRoot,
            quality: params.quality || null,
            previousPath: rowToUpdate.file_path,
            previousQuality: rowToUpdate.quality || null,
          });
        }

        return rowToUpdate.id;
      }
    }

    const explicitSource = normalizeSourceProvider(params.sourceProvider) || null;
    const sourceProvider = explicitSource ?? "unknown";
    const providerItemId = explicitSource && !isNonProviderSource(explicitSource)
      ? this.resolveSourceProviderItemId(
        params.sourceProvider,
        canonicalIdentity.providerEntityType,
        canonicalIdentity.providerId,
      )
      : null;

    const insert = db.prepare(`
      INSERT INTO TrackFiles (
        artist_metadata_id,
        library_id, release_group_id, album_edition_id, track_id, recording_id,
        source_audio_variant_id, file_class, source_quality, imported_quality,
        canonical_artist_mbid, canonical_release_group_mbid,
        canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
        provider, provider_entity_type, provider_id, library_slot,
        source_provider, provider_item_id,
        file_path, relative_path, library_root,
        filename, extension, file_size,
        file_type, quality,
        naming_template, expected_path, needs_rename,
        modified_at, verified_at,
        bit_depth, sample_rate, bitrate, codec, video_codec, channels, width, height,
        duration, fingerprint,
        file_hash, managed_tag_fingerprint,
        replaygain_track_gain, replaygain_track_peak, replaygain_album_gain, replaygain_album_peak,
        flac_level8_checked
      ) VALUES (
        ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, 0,
        ?, CURRENT_TIMESTAMP,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?
      )
      ON CONFLICT(file_path) DO UPDATE SET
        artist_metadata_id = excluded.artist_metadata_id,
        library_id = COALESCE(excluded.library_id, TrackFiles.library_id),
        release_group_id = COALESCE(excluded.release_group_id, TrackFiles.release_group_id),
        album_edition_id = COALESCE(excluded.album_edition_id, TrackFiles.album_edition_id),
        track_id = COALESCE(excluded.track_id, TrackFiles.track_id),
        recording_id = COALESCE(excluded.recording_id, TrackFiles.recording_id),
        source_audio_variant_id = COALESCE(excluded.source_audio_variant_id, TrackFiles.source_audio_variant_id),
        file_class = COALESCE(excluded.file_class, TrackFiles.file_class),
        source_quality = COALESCE(excluded.source_quality, TrackFiles.source_quality),
        imported_quality = COALESCE(excluded.imported_quality, TrackFiles.imported_quality),
        canonical_artist_mbid = COALESCE(excluded.canonical_artist_mbid, TrackFiles.canonical_artist_mbid),
        canonical_release_group_mbid = COALESCE(excluded.canonical_release_group_mbid, TrackFiles.canonical_release_group_mbid),
        canonical_release_mbid = COALESCE(excluded.canonical_release_mbid, TrackFiles.canonical_release_mbid),
        canonical_track_mbid = COALESCE(excluded.canonical_track_mbid, TrackFiles.canonical_track_mbid),
        canonical_recording_mbid = COALESCE(excluded.canonical_recording_mbid, TrackFiles.canonical_recording_mbid),
        provider = COALESCE(excluded.provider, TrackFiles.provider),
        provider_entity_type = COALESCE(excluded.provider_entity_type, TrackFiles.provider_entity_type),
        provider_id = COALESCE(excluded.provider_id, TrackFiles.provider_id),
        library_slot = COALESCE(excluded.library_slot, TrackFiles.library_slot),
        -- A real provider (a download import) replaces a weaker claim. 'external'
        -- and 'unknown' only fill a gap, so a rescan can never relabel a
        -- downloaded file as external.
        source_provider = CASE
          WHEN excluded.source_provider IS NULL OR excluded.source_provider = 'unknown' THEN TrackFiles.source_provider
          WHEN TrackFiles.source_provider IS NULL OR TrackFiles.source_provider = 'unknown' THEN excluded.source_provider
          WHEN excluded.source_provider = 'external' THEN TrackFiles.source_provider
          ELSE excluded.source_provider
        END,
        provider_item_id = CASE
          WHEN excluded.source_provider IS NOT NULL
            AND excluded.source_provider NOT IN ('external', 'unknown')
            AND excluded.provider_item_id IS NOT NULL THEN excluded.provider_item_id
          WHEN excluded.source_provider IS NOT NULL
            AND excluded.source_provider NOT IN ('external', 'unknown') THEN NULL
          ELSE TrackFiles.provider_item_id
        END,
        relative_path = excluded.relative_path,
        library_root = excluded.library_root,
        filename = excluded.filename,
        extension = excluded.extension,
        file_size = excluded.file_size,
        file_type = excluded.file_type,
        quality = excluded.quality,
        naming_template = COALESCE(excluded.naming_template, TrackFiles.naming_template),
        expected_path = excluded.expected_path,
        needs_rename = CASE WHEN excluded.expected_path IS NOT NULL AND excluded.expected_path != excluded.file_path THEN 1 ELSE 0 END,
        modified_at = excluded.modified_at,
        verified_at = CURRENT_TIMESTAMP,
        bit_depth = COALESCE(excluded.bit_depth, TrackFiles.bit_depth),
        sample_rate = COALESCE(excluded.sample_rate, TrackFiles.sample_rate),
        bitrate = COALESCE(excluded.bitrate, TrackFiles.bitrate),
        codec = COALESCE(excluded.codec, TrackFiles.codec),
        video_codec = COALESCE(excluded.video_codec, TrackFiles.video_codec),
        channels = COALESCE(excluded.channels, TrackFiles.channels),
        width = COALESCE(excluded.width, TrackFiles.width),
        height = COALESCE(excluded.height, TrackFiles.height),
        duration = COALESCE(excluded.duration, TrackFiles.duration),
        fingerprint = COALESCE(excluded.fingerprint, TrackFiles.fingerprint),
        file_hash = COALESCE(excluded.file_hash, TrackFiles.file_hash),
        managed_tag_fingerprint = COALESCE(excluded.managed_tag_fingerprint, CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.managed_tag_fingerprint
        END),
        replaygain_track_gain = COALESCE(excluded.replaygain_track_gain, CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.replaygain_track_gain
        END),
        replaygain_track_peak = COALESCE(excluded.replaygain_track_peak, CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.replaygain_track_peak
        END),
        replaygain_album_gain = COALESCE(excluded.replaygain_album_gain, CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.replaygain_album_gain
        END),
        replaygain_album_peak = COALESCE(excluded.replaygain_album_peak, CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.replaygain_album_peak
        END),
        flac_level8_checked = COALESCE(excluded.flac_level8_checked, CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.flac_level8_checked
        END),
        lyrics_state = CASE
          WHEN (TrackFiles.file_size IS NOT excluded.file_size OR TrackFiles.modified_at IS NOT excluded.modified_at) THEN NULL
          ELSE TrackFiles.lyrics_state
        END
    `);

    insert.run(
      artistMetadataId,
      libraryId,
      catalogIds.release_group_id,
      catalogIds.album_edition_id,
      catalogIds.track_id,
      catalogIds.recording_id,
      params.sourceAudioVariantId ?? null,
      fileClass,
      params.sourceQuality ?? params.quality ?? null,
      params.importedQuality ?? params.quality ?? null,
      canonicalIdentity.canonicalArtistMbid,
      canonicalIdentity.canonicalReleaseGroupMbid,
      canonicalIdentity.canonicalReleaseMbid,
      canonicalIdentity.canonicalTrackMbid,
      canonicalIdentity.canonicalRecordingMbid,
      canonicalIdentity.provider,
      canonicalIdentity.providerEntityType,
      canonicalIdentity.providerId,
      canonicalIdentity.librarySlot,
      sourceProvider,
      providerItemId,
      params.filePath,
      relativePath,
      params.libraryRoot,
      filename,
      extension,
      fileSize,
      params.fileType,
      params.quality || null,
      params.namingTemplate || null,
      expectedPath,
      modifiedAt,
      params.bitDepth || null,
      params.sampleRate || null,
      params.bitrate || null,
      params.codec || null,
      params.videoCodec || null,
      params.channels || null,
      params.width || null,
      params.height || null,
      params.duration || null,
      params.fingerprint || null,
      params.fileHash ?? null,
      params.managedTagFingerprint ?? null,
      params.replaygainTrackGain ?? null,
      params.replaygainTrackPeak ?? null,
      params.replaygainAlbumGain ?? null,
      params.replaygainAlbumPeak ?? null,
      params.flacLevel8Checked ?? null,
    );

    if (params.removeFromUnmapped !== false) {
      db.prepare("DELETE FROM UnmappedFiles WHERE file_path = ?").run(params.filePath);
    }

    if (this.isTrackedAssetFileType(params.fileType)) {
      this.enforceTrackedAssetIdentity({
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId || null,
        fileType: params.fileType,
        libraryRoot: params.libraryRoot,
        librarySlot: canonicalIdentity.librarySlot,
        provider: canonicalIdentity.provider,
        providerEntityType: canonicalIdentity.providerEntityType,
        providerId: canonicalIdentity.providerId,
      });
    }

    // SQLite leaves `last_insert_rowid()` unchanged when ON CONFLICT takes the
    // UPDATE branch. A previous, unrelated insert can therefore make
    // the statement result's `lastInsertRowid` identify the wrong TrackFiles
    // row. Resolve the
    // operation result from the unique path this statement just persisted.
    const persistedRow = db.prepare(`
      SELECT id FROM TrackFiles WHERE file_path = ? LIMIT 1
    `).get(params.filePath) as { id: number } | undefined;
    if (!persistedRow) {
      throw new Error(
        `TrackFiles upsert for ${params.filePath} completed without a resolvable row`,
      );
    }
    const insertedId = persistedRow.id;

    if (!existingPathRow) {
      this.emitFileAdded({
        libraryFileId: insertedId || null,
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId || null,
        fileType: params.fileType,
        filePath: params.filePath,
        libraryRoot: params.libraryRoot,
        quality: params.quality || null,
      });
    } else if (hasMeaningfulLibraryFileChange(existingPathRow, {
      artistId: params.artistId,
      albumId: params.albumId || null,
      mediaId: params.mediaId || null,
      filePath: params.filePath,
      relativePath,
      libraryRoot: params.libraryRoot,
      fileType: params.fileType,
      quality: params.quality || null,
    })) {
      this.emitFileUpgraded({
        libraryFileId: existingPathRow.id,
        artistId: params.artistId,
        albumId: params.albumId || null,
        mediaId: params.mediaId || null,
        fileType: params.fileType,
        filePath: params.filePath,
        libraryRoot: params.libraryRoot,
        quality: params.quality || null,
        previousPath: existingPathRow.file_path,
        previousQuality: existingPathRow.quality || null,
      });
    }

    return insertedId;
  }

  private static compareTrackedAssets(left: TrackedAssetRow, right: TrackedAssetRow): number {
    const score = (row: TrackedAssetRow) => {
      const resolvedPath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      });
      const computedExpectedPath =
        row.expected_path || this.computeExpectedPath(row).expectedPath || null;
      const normalizedExpected = computedExpectedPath ? normalizeResolvedPath(computedExpectedPath) : "";
      const normalizedResolvedPath = normalizeResolvedPath(resolvedPath);
      const normalizedStoredPath = normalizeResolvedPath(row.file_path);

      return {
        resolvedMatchesExpected: normalizedExpected && normalizedResolvedPath === normalizedExpected ? 1 : 0,
        storedMatchesExpected: normalizedExpected && normalizedStoredPath === normalizedExpected ? 1 : 0,
        exists: fs.existsSync(resolvedPath) ? 1 : 0,
        verified: row.verified_at ? 1 : 0,
        modifiedAt: toTimestamp(row.modified_at),
        createdAt: toTimestamp(row.created_at),
        id: row.id,
      };
    };

    const leftScore = score(left);
    const rightScore = score(right);

    return (
      rightScore.resolvedMatchesExpected - leftScore.resolvedMatchesExpected ||
      rightScore.storedMatchesExpected - leftScore.storedMatchesExpected ||
      rightScore.exists - leftScore.exists ||
      rightScore.verified - leftScore.verified ||
      rightScore.modifiedAt - leftScore.modifiedAt ||
      rightScore.createdAt - leftScore.createdAt ||
      rightScore.id - leftScore.id
    );
  }

  static enforceTrackedAssetIdentity(params: {
    artistId: string;
    albumId?: string | null;
    mediaId?: string | null;
    fileType: string;
    libraryRoot?: string | null;
    librarySlot?: string | null;
    provider?: string | null;
    providerEntityType?: string | null;
    providerId?: string | null;
  }): { removed: number } {
    const tableName = isLyricExtraFileType(params.fileType) ? "LyricFiles" :
                      isMetadataExtraFileType(params.fileType) ? "MetadataFiles" : "ExtraFiles";

    const identity = this.getSidecarIdentity(tableName, params);
    if (!identity) {
      return { removed: 0 };
    }

    const fileTypeSelect = tableName === "LyricFiles" ? "'lyrics' AS file_type" : "file_type AS file_type";

    const rows = db.prepare(`
      SELECT id AS id,
        track_file_id,
        artist_id AS artist_metadata_id,
        COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
        COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
        file_path AS file_path,
        relative_path AS relative_path,
        library_root AS library_root,
        ${fileTypeSelect},
        extension AS extension,
        expected_path AS expected_path,
        last_updated AS verified_at,
        last_updated AS modified_at,
        added AS created_at
      FROM ${tableName}
      WHERE ${identity.sql}
      ORDER BY id DESC
    `).all(...identity.values) as TrackedAssetRow[];

    if (rows.length <= 1) {
      return { removed: 0 };
    }

    const folderScoped = !params.mediaId && FOLDER_SCOPED_METADATA_TYPES.has(params.fileType);
    if (!folderScoped) {
      // Lyrics/extras belong to a physical playable file. The same recording
      // or provider track may occur in several editions in this library.
      const copies = new Map<string, TrackedAssetRow[]>();
      for (const row of rows) {
        const key = row.track_file_id != null
          ? `track-file:${row.track_file_id}`
          : `folder:${path.dirname(normalizeResolvedPath(resolveStoredLibraryPath({
            filePath: row.file_path, libraryRoot: row.library_root, relativePath: row.relative_path,
          })))}`;
        const group = copies.get(key) ?? [];
        group.push(row);
        copies.set(key, group);
      }
      let removed = 0;
      for (const group of copies.values()) removed += this.removeDuplicateTrackedAssetRows(tableName, group);
      return { removed };
    }

    // Absence of adjacent audio is not proof that a sidecar is debris: artist
    // artwork, empty monitored folders and incomplete edition ownership are
    // valid cases. Distinct paths require verified journaled cleanup.
    const byDirectory = new Map<string, TrackedAssetRow[]>();
    for (const row of rows) {
      const directory = path.dirname(normalizeResolvedPath(resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      })));
      const group = byDirectory.get(directory) ?? [];
      group.push(row);
      byDirectory.set(directory, group);
    }

    let removed = 0;
    for (const group of byDirectory.values()) {
      removed += this.removeDuplicateTrackedAssetRows(tableName, group);
    }
    if (removed > 0) {
      console.log(`[${tableName}] Removed ${removed} duplicate tracked ${params.fileType} file(s) for artist ${params.artistId}.`);
    }
    return { removed };
  }

  private static removeDuplicateTrackedAssetRows(
    tableName: "MetadataFiles" | "LyricFiles" | "ExtraFiles",
    rows: TrackedAssetRow[],
  ): number {
    if (rows.length <= 1) {
      return 0;
    }

    const [keep, ...remove] = [...rows].sort((left, right) => this.compareTrackedAssets(left, right));
    const keepResolvedPath = normalizeResolvedPath(resolveStoredLibraryPath({
      filePath: keep.file_path,
      libraryRoot: keep.library_root,
      relativePath: keep.relative_path,
    }));

    let removed = 0;
    const idsToDelete: number[] = [];
    for (const row of remove) {
      const resolvedPath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      });

      // Only redundant database aliases of the same resolved path can be
      // merged here. Never remove a distinct physical sidecar during upsert.
      if (normalizeResolvedPath(resolvedPath) !== keepResolvedPath) continue;
      ExtraFileService.mergeLibraryAssociations(tableName, row.id, keep.id);
      idsToDelete.push(row.id);
      this.emitFileDeleted({
        libraryFileId: row.id,
        artistId: row.artist_metadata_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        fileType: row.file_type,
        filePath: resolvedPath,
        libraryRoot: row.library_root,
        reason: "duplicate-tracked-asset",
        missing: !fs.existsSync(resolvedPath),
      });
      removed += 1;
    }

    if (idsToDelete.length > 0) {
      batchDelete(tableName, idsToDelete);
    }

    return removed;
  }

  static pruneDuplicateTrackedAssets(artistId?: string): { removed: number } {
    let removed = 0;
    const sidecarArtistKey = artistId ? (resolveArtistMbid(artistId) ?? artistId) : null;
    const params = sidecarArtistKey ? [sidecarArtistKey] : [];

    // MetadataFiles duplicates
    const metadataGroups = db.prepare(`
      SELECT artist_id AS artist_metadata_id,
             COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
             COALESCE(canonical_track_mbid, canonical_recording_mbid) AS media_id,
             provider AS provider,
             provider_entity_type AS provider_entity_type,
             provider_id AS provider_id,
             file_type AS file_type,
             library_root AS library_root,
             library_slot AS library_slot
      FROM MetadataFiles
      ${sidecarArtistKey ? "WHERE artist_id = ?" : ""}
      GROUP BY artist_id, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type, provider_id, file_type, library_root, library_slot
      HAVING COUNT(*) > 1
    `).all(...params) as Array<{
      artist_metadata_id: string;
      album_id: string | null;
      media_id: string | null;
      provider: string | null;
      provider_entity_type: string | null;
      provider_id: string | null;
      file_type: string;
      library_root: string;
      library_slot: string;
    }>;

    for (const group of metadataGroups) {
      removed += this.enforceTrackedAssetIdentity({
        artistId: group.artist_metadata_id,
        albumId: group.album_id,
        mediaId: group.media_id,
        fileType: group.file_type,
        libraryRoot: group.library_root,
        librarySlot: group.library_slot,
        provider: group.provider,
        providerEntityType: group.provider_entity_type,
        providerId: group.provider_id,
      }).removed;
    }

    // ExtraFiles duplicates
    const extraGroups = db.prepare(`
      SELECT artist_id AS artist_metadata_id,
             COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
             COALESCE(canonical_track_mbid, canonical_recording_mbid) AS media_id,
             provider AS provider,
             provider_entity_type AS provider_entity_type,
             provider_id AS provider_id,
             file_type AS file_type,
             library_root AS library_root,
             library_slot AS library_slot
      FROM ExtraFiles
      ${sidecarArtistKey ? "WHERE artist_id = ?" : ""}
      GROUP BY artist_id, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type, provider_id, file_type, library_root, library_slot
      HAVING COUNT(*) > 1
    `).all(...params) as Array<{
      artist_metadata_id: string;
      album_id: string | null;
      media_id: string | null;
      provider: string | null;
      provider_entity_type: string | null;
      provider_id: string | null;
      file_type: string;
      library_root: string;
      library_slot: string;
    }>;

    for (const group of extraGroups) {
      removed += this.enforceTrackedAssetIdentity({
        artistId: group.artist_metadata_id,
        albumId: group.album_id,
        mediaId: group.media_id,
        fileType: group.file_type,
        libraryRoot: group.library_root,
        librarySlot: group.library_slot,
        provider: group.provider,
        providerEntityType: group.provider_entity_type,
        providerId: group.provider_id,
      }).removed;
    }

    // LyricFiles duplicates
    const lyricGroups = db.prepare(`
      SELECT artist_id AS artist_metadata_id,
             COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
             COALESCE(canonical_track_mbid, canonical_recording_mbid) AS media_id,
             provider AS provider,
             provider_entity_type AS provider_entity_type,
             provider_id AS provider_id,
             library_root AS library_root,
             library_slot AS library_slot
      FROM LyricFiles
      ${sidecarArtistKey ? "WHERE artist_id = ?" : ""}
      GROUP BY artist_id, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type, provider_id, library_root, library_slot
      HAVING COUNT(*) > 1
    `).all(...params) as Array<{
      artist_metadata_id: string;
      album_id: string | null;
      media_id: string | null;
      provider: string | null;
      provider_entity_type: string | null;
      provider_id: string | null;
      library_root: string;
      library_slot: string;
    }>;

    for (const group of lyricGroups) {
      removed += this.enforceTrackedAssetIdentity({
        artistId: group.artist_metadata_id,
        albumId: group.album_id,
        mediaId: group.media_id,
        fileType: "lyrics",
        libraryRoot: group.library_root,
        librarySlot: group.library_slot,
        provider: group.provider,
        providerEntityType: group.provider_entity_type,
        providerId: group.provider_id,
      }).removed;
    }

    return { removed };
  }

  static async pruneStaleTrackedAssets(
    artistId?: string,
    options?: {
      isCancelled?: () => boolean;
      isTimedOut?: () => boolean;
      yieldToEventLoop?: () => Promise<void>;
    },
  ): Promise<{ removed: number }> {
    let totalRemoved = 0;
    const sidecarArtistKey = artistId ? (resolveArtistMbid(artistId) ?? artistId) : null;
    const params = sidecarArtistKey ? [sidecarArtistKey] : [];

    const tables = [
      { name: "MetadataFiles", fileTypeSql: "file_type AS file_type", qualitySql: "NULL AS quality" },
      { name: "ExtraFiles", fileTypeSql: "file_type AS file_type", qualitySql: "NULL AS quality" },
      { name: "LyricFiles", fileTypeSql: "'lyrics' AS file_type", qualitySql: "quality AS quality" },
    ] as const;

    for (const table of tables) {
      let cursor = 0;
      while (true) {
        if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
        if (options?.isTimedOut?.()) return { removed: totalRemoved };
        if (options?.yieldToEventLoop) {
          await options.yieldToEventLoop();
        }

        const rows = db.prepare(`
          SELECT id AS id,
            artist_id AS artist_metadata_id,
            COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
            COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
            file_path AS file_path,
            relative_path AS relative_path,
            library_root AS library_root,
            ${table.fileTypeSql},
            ${table.qualitySql}
          FROM ${table.name}
          WHERE id > ? ${sidecarArtistKey ? "AND artist_id = ?" : ""}
          ORDER BY id ASC
          LIMIT 128
        `).all(cursor, ...params) as Array<{
          id: number;
          artist_metadata_id: number;
          album_id: number | null;
          media_id: number | null;
          file_path: string;
          relative_path: string | null;
          library_root: string | null;
          file_type: string;
          quality: string | null;
        }>;

        if (!rows.length) break;
        cursor = rows[rows.length - 1].id;
        const missing: Array<{ row: typeof rows[number]; resolvedPath: string }> = [];
        const STAT_CONCURRENCY = 16;
        for (let i = 0; i < rows.length; i += STAT_CONCURRENCY) {
          const chunk = rows.slice(i, i + STAT_CONCURRENCY);
          await Promise.all(chunk.map(async (row) => {
            const resolvedPath = resolveStoredLibraryPath({
              filePath: row.file_path,
              libraryRoot: row.library_root,
              relativePath: row.relative_path,
            });
            try {
              await fs.promises.stat(resolvedPath);
            } catch (error) {
              if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
                missing.push({ row, resolvedPath });
              }
            }
          }));
        }
        if (missing.length) await withSqliteWriteGate(() => db.transaction(() => {
          const remove = db.prepare(`DELETE FROM ${table.name} WHERE id = ?
            AND file_path = ? AND relative_path IS ? AND library_root IS ?`);
          for (const { row, resolvedPath } of missing) {
            // A scan/rename may have repaired the row while stat yielded.
            if (!remove.run(row.id, row.file_path, row.relative_path, row.library_root).changes) continue;
            totalRemoved++;
            this.emitFileDeleted({
              libraryFileId: row.id,
              artistId: row.artist_metadata_id,
              albumId: row.album_id,
              mediaId: row.media_id,
              fileType: row.file_type,
              filePath: resolvedPath,
              libraryRoot: row.library_root,
              quality: row.quality,
              reason: "stale-tracked-asset",
              missing: true,
            });
          }
        })(), "housekeeping:stale-assets:batch");
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }

    return { removed: totalRemoved };
  }

  /**
   * Canonical delete-candidate selection for {@link pruneUnmonitoredFiles}.
   *
   * A file is kept when its *edition* (not merely its album) is still monitored
   * in that library, or — for videos — when its recording is in LibraryVideos:
   *  - audio with a known edition (`album_edition_id` or `canonical_release_mbid`):
   *    a `LibraryEditions` row for that exact edition + library;
   *  - audio without edition identity: the album-level `LibraryAlbums` row
   *    (legacy imports we cannot classify more tightly);
   *  - video / recording-scoped files: their exact `Recordings` row.
   *
   * A file is a prune candidate only when it has at least one canonical anchor
   * AND none of those anchors are monitored. Files with no canonical anchor at
   * all are left untouched (unclassifiable — never auto-deleted). Album-level
   * monitoring alone does not keep leftover files from unmonitored editions of
   * a still-monitored album (All This Bad Blood after the user unmonitors it
   * while Bad Blood X stays selected). Filling a hole on the remaining edition
   * is the organizer's job; prune must not leave ghost TrackFiles in a wiped
   * unmonitored folder.
   */
  static selectUnmonitoredFileRows(artistId: string): Array<{
    id: number;
    artist_metadata_id: number;
    file_type: string;
    quality: string | null;
    file_path: string;
    library_root: string;
    album_id: number | null;
    media_id: number | null;
  }> {
    const artistMetadataId = resolveArtistMetadataId(artistId);
    if (artistMetadataId == null) return [];
    return db.prepare(`
      SELECT lf.id, lf.artist_metadata_id, NULL AS album_id, lf.provider_id AS media_id, lf.file_type, lf.quality, lf.file_path, lf.library_root
      FROM TrackFiles lf
      JOIN ArtistMetadata art ON art.id = lf.artist_metadata_id
      LEFT JOIN LibraryAlbums library_group
        ON library_group.library_id = lf.library_id
       AND library_group.release_group_id = lf.release_group_id
      LEFT JOIN AlbumEditions file_edition
        ON file_edition.id = COALESCE(
          lf.album_edition_id,
          (
            SELECT edition.id
            FROM AlbumEditions edition
            WHERE edition.mbid = lf.canonical_release_mbid
            LIMIT 1
          )
        )
      LEFT JOIN LibraryEditions library_edition
        ON library_edition.library_id = lf.library_id
       AND library_edition.edition_id = file_edition.id
      LEFT JOIN Recordings rec
        ON rec.id = COALESCE(
          lf.recording_id,
          (
            SELECT recording.id
            FROM Recordings recording
            WHERE recording.mbid = lf.canonical_recording_mbid
            LIMIT 1
          )
        )
      WHERE lf.artist_metadata_id = ?
        AND (
          (lf.library_id IS NOT NULL AND lf.release_group_id IS NOT NULL)
          OR lf.recording_id IS NOT NULL
          OR rec.id IS NOT NULL
          OR lf.album_edition_id IS NOT NULL
          OR (lf.canonical_release_mbid IS NOT NULL AND TRIM(lf.canonical_release_mbid) != '')
        )
        AND (
          (
            (lf.file_class = 'video' OR lf.file_type = 'video')
            AND rec.id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM LibraryVideos selected_video
              JOIN Libraries selected_video_library
                ON selected_video_library.id = selected_video.library_id
               AND selected_video_library.enabled = 1
              WHERE selected_video.video_recording_id = rec.id
            )
          )
          OR (
            (lf.file_class IS NULL OR lf.file_class != 'video')
            AND lf.file_type != 'video'
            AND file_edition.id IS NOT NULL
            AND library_edition.id IS NULL
          )
          OR (
            (lf.file_class IS NULL OR lf.file_class != 'video')
            AND lf.file_type != 'video'
            AND file_edition.id IS NULL
            AND library_group.id IS NULL
          )
        )
    `).all(artistMetadataId) as Array<{
      id: number;
      artist_metadata_id: number;
      file_type: string;
      quality: string | null;
      file_path: string;
      library_root: string;
      album_id: number | null;
      media_id: number | null;
    }>;
  }

  /**
   * Restore an already-imported file's edition from the release MBID in its
   * path. Scan used to re-resolve those files onto the selected or uniquely
   * monitored sibling that carried the same recording, which made a later
   * rename move correctly linked audio onto a different edition. This no
   * longer consults LibraryEditions or provider identity for that purpose.
   * Track identity may still be corrected within the path's edition from the
   * filename. Files whose path does not name an edition are left alone.
   */
  static rebindFilesToMonitoredEditions(artistId: string): { rebound: number } {
    return this.restoreEditionLinkageFromPath(artistId);
  }

  static restoreMismatchedEditionLinkageFromPath(): { restored: number } {
    const artists = db.prepare(`
      SELECT DISTINCT artist.mbid AS artist_id
      FROM TrackFiles f
      JOIN ArtistMetadata artist ON artist.id = f.artist_metadata_id
      WHERE f.file_type IN ('track', 'video')
        AND f.canonical_recording_mbid IS NOT NULL
        AND f.file_path LIKE '%{mbid-%'
        AND (
          f.canonical_release_mbid IS NULL
          OR INSTR(LOWER(f.file_path), '{mbid-' || LOWER(f.canonical_release_mbid) || '}') = 0
        )
    `).all() as Array<{ artist_id: string }>;
    let restored = 0;
    for (const artist of artists) {
      restored += this.restoreEditionLinkageFromPath(artist.artist_id).rebound;
    }
    return { restored };
  }

  static restoreEditionLinkageFromPath(artistId: string): { rebound: number } {
    const artistMetadataId = resolveArtistMetadataId(artistId);
    if (artistMetadataId == null) return { rebound: 0 };
    const rows = db.prepare(`
      SELECT
        id, file_path, canonical_release_group_mbid, canonical_release_mbid,
        canonical_track_mbid, canonical_recording_mbid
      FROM TrackFiles
      WHERE artist_metadata_id = ?
        AND file_type IN ('track', 'video')
        AND canonical_recording_mbid IS NOT NULL
    `).all(artistMetadataId) as Array<{
      id: number;
      file_path: string;
      canonical_release_group_mbid: string | null;
      canonical_release_mbid: string | null;
      canonical_track_mbid: string | null;
      canonical_recording_mbid: string | null;
    }>;
    if (rows.length === 0) return { rebound: 0 };

    let rebound = 0;
    const update = db.prepare(`
      UPDATE TrackFiles
      SET album_edition_id = ?,
          track_id = ?,
          recording_id = ?,
          canonical_release_mbid = ?,
          canonical_track_mbid = ?,
          canonical_recording_mbid = COALESCE(?, canonical_recording_mbid),
          canonical_release_group_mbid = COALESCE(?, canonical_release_group_mbid)
      WHERE id = ?
    `);
    for (const row of rows) {
      const folderTrack = pathEditionTrackForPath(row.file_path, row.canonical_recording_mbid);
      // A path that names a real edition is authoritative. Otherwise keep the
      // stored edition and only correct the track within it from the filename.
      const releaseMbid = folderTrack?.releaseMbid ?? row.canonical_release_mbid;
      if (!releaseMbid || !row.canonical_recording_mbid) continue;
      const namedTrack = filenameTrackOnRelease(
        row.file_path,
        releaseMbid,
        row.canonical_recording_mbid,
      );
      const trackMbid = namedTrack ?? folderTrack?.trackMbid ?? (
        releaseMbid === row.canonical_release_mbid ? row.canonical_track_mbid : null
      );
      const releaseGroupMbid = folderTrack?.releaseGroupMbid ?? row.canonical_release_group_mbid;
      const recordingMbid = row.canonical_recording_mbid;
      if (!trackMbid) continue;
      if (
        releaseMbid === row.canonical_release_mbid
        && trackMbid === row.canonical_track_mbid
      ) {
        continue;
      }
      const catalogIds = db.prepare(`
        SELECT
          (SELECT id FROM AlbumEditions WHERE mbid = ?) AS album_edition_id,
          (SELECT id FROM Tracks WHERE mbid = ?) AS track_id,
          (SELECT id FROM Recordings WHERE mbid = ?) AS recording_id
      `).get(
        releaseMbid,
        trackMbid,
        recordingMbid,
      ) as {
        album_edition_id: number | null;
        track_id: number | null;
        recording_id: number | null;
      };
      if (!catalogIds.album_edition_id || !catalogIds.track_id) continue;
      update.run(
        catalogIds.album_edition_id,
        catalogIds.track_id,
        catalogIds.recording_id,
        releaseMbid,
        trackMbid,
        recordingMbid,
        releaseGroupMbid,
        row.id,
      );
      rebound += 1;
    }
    if (rebound > 0) {
      console.log(`[TrackFiles] Restored ${rebound} file(s) onto the edition named in their path for artist ${artistId}`);
    }
    return { rebound };
  }

  static pruneUnmonitoredFiles(
    artistId: string,
    options?: {
      mode?: "coverage" | "immediate";
      releaseGroupIds?: readonly number[];
      editionIds?: readonly number[];
      recordingIds?: readonly number[];
      /** Skip artist-wide folder sweeps. Used after one import. */
      filesOnly?: boolean;
    },
  ): { deleted: number; missing: number; errors: number } {
    const artistMonitored = isArtistLibraryMonitored(artistId);

    // Unmonitoring an artist does not implicitly wipe the artist folder.
    // Automatic cleanup only applies while the artist remains managed and curation explicitly unmonitors child items.
    // Do not rebind here: that would absorb an unmonitored edition's files onto
    // the remaining selected edition instead of deleting them.
    if (!artistMonitored) {
      return { deleted: 0, missing: 0, errors: 0 };
    }

    const candidates = LibraryFilesService.selectUnmonitoredFileRows(artistId);
    const decisions = classifyUnmonitoredFileDeletes(db, candidates.map((row) => row.id), {
      mode: options?.mode ?? "coverage",
      releaseGroupIds: options?.releaseGroupIds,
      editionIds: options?.editionIds,
      recordingIds: options?.recordingIds,
    });
    const deleteIds = new Set(decisions.filter((decision) => decision.delete).map((decision) => decision.id));
    const rows = candidates.filter((row) => deleteIds.has(row.id));
    const prunedDirectories = new Map<string, { directory: string; libraryRoot: string }>();

    if (rows.length === 0) {
      if (options?.filesOnly) return { deleted: 0, missing: 0, errors: 0 };
      const untracked = this.pruneUntrackedMediaInUnmonitoredEditionFolders(artistId);
      const renamed = this.pruneLeftoverRenamedAlbumFolders(artistId);
      return {
        deleted: untracked.deleted + renamed.deleted,
        missing: untracked.missing + renamed.missing,
        errors: untracked.errors + renamed.errors,
      };
    }

    const linkedExtras = captureLinkedExtras(rows.map((row) => row.id));
    const deletedTrackFileIds: number[] = [];
    const storedFilePaths: string[] = [];

    let deleted = 0;
    let missing = 0;
    let errors = 0;

    for (const row of rows) {
      let canRemove = true;
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
      });
      const exists = fs.existsSync(resolvedFilePath);
      if (exists) {
        try {
          fs.rmSync(resolvedFilePath, { force: true });
        } catch (error) {
          console.warn(`[TrackFiles] Failed to delete ${resolvedFilePath}:`, error);
          canRemove = false;
          errors += 1;
        }
      } else {
        missing += 1;
      }

      if (!canRemove) continue;

      db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(row.id);
      deletedTrackFileIds.push(row.id);
      storedFilePaths.push(row.file_path);

      try {
        recordHistoryEvent({
          artistId: row.artist_metadata_id,
          albumId: row.album_id,
          mediaId: row.media_id,
          libraryFileId: row.id,
          eventType: HISTORY_EVENT_TYPES.TrackFileDeleted,
          quality: row.quality,
          data: {
            deletedPath: resolvedFilePath,
            fileType: row.file_type,
            missing: !exists,
          },
        });
      } catch (historyError) {
        console.warn(`[TrackFiles] Failed to record prune history for row ${row.id}:`, historyError);
      }

      this.emitFileDeleted({
        libraryFileId: row.id,
        artistId: row.artist_metadata_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        fileType: row.file_type,
        filePath: resolvedFilePath,
        libraryRoot: row.library_root,
        quality: row.quality,
        reason: "prune-unmonitored",
        missing: !exists,
      });

      deleted += exists ? 1 : 0;

      const root = resolveLibraryRootPath(row.library_root, row.file_path);

      if (root) {
        const directory = path.dirname(resolvedFilePath);
        prunedDirectories.set(normalizeResolvedPath(directory), { directory, libraryRoot: row.library_root });
        removeEmptyParents(directory, root);
      }
    }

    const extras = releaseExtrasForDeletedTrackFiles({
      scope: { kind: "all-libraries" },
      deletedTrackFileIds,
      storedFilePaths,
      linkedExtras,
    });
    deleted += extras.deleted;
    missing += extras.missing;
    errors += extras.errors;

    const leftovers = this.pruneLeftoversInEditionDirectories(prunedDirectories);
    deleted += leftovers.deleted;
    missing += leftovers.missing;
    errors += leftovers.errors;
    if (!options?.filesOnly) {
      const untracked = this.pruneUntrackedMediaInUnmonitoredEditionFolders(artistId);
      deleted += untracked.deleted;
      missing += untracked.missing;
      errors += untracked.errors;
      const renamed = this.pruneLeftoverRenamedAlbumFolders(artistId);
      deleted += renamed.deleted;
      missing += renamed.missing;
      errors += renamed.errors;
    }

    return { deleted, missing, errors };
  }

  private static readonly LEFTOVER_MEDIA_EXTENSIONS = new Set([
    ".flac", ".alac", ".wav", ".aiff", ".mp3", ".m4a", ".aac", ".ogg", ".opus",
    ".wma", ".ape", ".mp2", ".mp4", ".m4v", ".mkv", ".mov", ".webm",
  ]);

  private static directorySqlPrefixBounds(
    directory: string,
    caseInsensitive: boolean,
  ): { lower: string; upper: string } | null {
    const slashNormalized = normalizeComparablePath(directory, false);
    if (!slashNormalized) return null;
    if (!caseInsensitive) {
      return { lower: `${slashNormalized}/`, upper: `${slashNormalized}0` };
    }
    // SQLite LOWER() folds ASCII A-Z only, while case-insensitive filesystems
    // fold Unicode too. Narrow the SQL range to the longest pure-ASCII leading
    // path prefix so non-ASCII uppercase or mixed-case folders (É, Ö, İ, ...)
    // stay inside the indexed range, then confirm exact membership in JS.
    const segments = slashNormalized.split("/");
    const firstNonAsciiIndex = segments.findIndex((segment) => {
      for (let i = 0; i < segment.length; i++) {
        if (segment.charCodeAt(i) > 0x7f) return true;
      }
      return false;
    });
    const asciiSegments = firstNonAsciiIndex === -1 ? segments : segments.slice(0, firstNonAsciiIndex);
    if (asciiSegments.length === 0) return null;
    const asciiPrefix = asciiSegments
      .join("/")
      .replace(/[A-Z]/g, (char) => char.toLowerCase());
    return { lower: `${asciiPrefix}/`, upper: `${asciiPrefix}0` };
  }

  private static directoryHasMonitoredAudio(directory: string): boolean {
    const caseInsensitive = process.platform === "win32" || isCaseInsensitivePath(directory);
    const normalizedDir = normalizeComparablePath(directory, caseInsensitive);
    if (!normalizedDir) return false;
    const comparableCol = comparablePathColumnSql("lf.file_path", caseInsensitive);
    const bounds = this.directorySqlPrefixBounds(directory, caseInsensitive);
    const rows = (bounds
      ? db.prepare(`
          SELECT lf.file_path, lf.library_id, lf.album_edition_id
          FROM TrackFiles lf
          WHERE lf.file_type IN ('track', 'video')
            AND ${comparableCol} >= ?
            AND ${comparableCol} < ?
        `).all(bounds.lower, bounds.upper)
      : db.prepare(`
          SELECT lf.file_path, lf.library_id, lf.album_edition_id
          FROM TrackFiles lf
          WHERE lf.file_type IN ('track', 'video')
        `).all()) as Array<{ file_path: string; library_id: number | null; album_edition_id: number | null }>;
    return rows.some((row) => {
      if (normalizeComparablePath(path.dirname(row.file_path), caseInsensitive) !== normalizedDir) return false;
      if (row.library_id == null || row.album_edition_id == null) return false;
      const monitored = db.prepare(`
        SELECT 1 FROM LibraryEditions
        WHERE library_id = ? AND edition_id = ?
        LIMIT 1
      `).get(row.library_id, row.album_edition_id);
      return Boolean(monitored);
    });
  }

  private static directoryHasTrackedMedia(directory: string, includeSubdirectories = false): boolean {
    const caseInsensitive = process.platform === "win32" || isCaseInsensitivePath(directory);
    const normalizedDir = normalizeComparablePath(directory, caseInsensitive);
    if (!normalizedDir) return false;
    const comparableCol = comparablePathColumnSql("file_path", caseInsensitive);
    const bounds = this.directorySqlPrefixBounds(directory, caseInsensitive);
    const rows = (bounds
      ? db.prepare(`
          SELECT file_path
          FROM TrackFiles
          WHERE file_type IN ('track', 'video')
            AND ${comparableCol} >= ?
            AND ${comparableCol} < ?
        `).all(bounds.lower, bounds.upper)
      : db.prepare(`
          SELECT file_path
          FROM TrackFiles
          WHERE file_type IN ('track', 'video')
        `).all()) as Array<{ file_path: string }>;
    if (includeSubdirectories) {
      return rows.some((row) => {
        const rowDir = normalizeComparablePath(path.dirname(row.file_path), caseInsensitive);
        return rowDir === normalizedDir || rowDir.startsWith(`${normalizedDir}/`);
      });
    }
    return rows.some((row) => normalizeComparablePath(path.dirname(row.file_path), caseInsensitive) === normalizedDir);
  }

  private static deleteLeftoverPath(filePath: string, libraryRoot: string): boolean {
    const resolved = resolveStoredLibraryPath({ filePath, libraryRoot });
    let deletedPhysical = false;
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { force: true });
      deletedPhysical = true;
    }
    db.prepare("DELETE FROM UnmappedFiles WHERE file_path = ?").run(resolved);
    db.prepare("DELETE FROM UnmappedFiles WHERE file_path = ?").run(filePath);
    db.prepare("DELETE FROM TrackFiles WHERE file_path = ?").run(resolved);
    db.prepare("DELETE FROM TrackFiles WHERE file_path = ?").run(filePath);
    for (const table of ["MetadataFiles", "LyricFiles", "ExtraFiles"] as const) {
      db.prepare(`DELETE FROM ${table} WHERE file_path = ?`).run(resolved);
      db.prepare(`DELETE FROM ${table} WHERE file_path = ?`).run(filePath);
    }
    return deletedPhysical;
  }

  /**
   * After tracked unmonitored files are gone, wipe leftover sidecars/media in
   * those album folders when no tracked or monitored audio remains there.
   */
  private static pruneLeftoversInEditionDirectories(
    directories: Map<string, { directory: string; libraryRoot: string }>,
  ): { deleted: number; missing: number; errors: number } {
    let deleted = 0;
    let missing = 0;
    let errors = 0;
    for (const { directory, libraryRoot } of directories.values()) {
      if (this.directoryHasMonitoredAudio(directory) || this.directoryHasTrackedMedia(directory)) continue;
      if (!fs.existsSync(directory)) continue;
      try {
        const entries = fs.readdirSync(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const fullPath = path.join(directory, entry.name);
          try {
            if (this.deleteLeftoverPath(fullPath, libraryRoot)) deleted += 1;
            else missing += 1;
          } catch (error) {
            console.warn(`[TrackFiles] Failed leftover delete ${fullPath}:`, error);
            errors += 1;
          }
        }
        const root = resolveLibraryRootPath(libraryRoot, directory);
        if (root) removeEmptyParents(directory, root);
      } catch (error) {
        console.warn(`[TrackFiles] Failed leftover sweep of ${directory}:`, error);
        errors += 1;
      }
    }
    return { deleted, missing, errors };
  }

  /**
   * Album folders left behind when naming started embedding `{mbid-…}`: the
   * imported copy lives in `Title (year) {mbid-…}` while the old `Title (year)`
   * folder stays on disk, often only as UnmappedFiles. Remove-unmonitored
   * never saw those files because they have no TrackFiles row.
   */
  private static pruneLeftoverRenamedAlbumFolders(
    artistId: string,
  ): { deleted: number; missing: number; errors: number } {
    const artist = loadArtistMetadataIdentity(artistId);
    if (!artist) return { deleted: 0, missing: 0, errors: 0 };
    const artistFolder = resolveArtistFolderFromRecord({
      name: artist.name,
      mbid: artist.mbid || null,
      path: artist.path || null,
    });
    const roots = [
      Config.getMusicPath(),
      Config.getSpatialPath(),
      Config.getVideoPath(),
    ].filter((root): root is string => Boolean(root));

    let deleted = 0;
    let missing = 0;
    let errors = 0;

    for (const root of roots) {
      const artistDir = path.join(root, artistFolder);
      if (!fs.existsSync(artistDir)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(artistDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const albumDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      const byBase = new Map<string, string[]>();
      for (const name of albumDirs) {
        const base = cleanPathLabel(name)
          .replace(/\s*\((?:19|20)\d{2}\)\s*$/, "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (!base) continue;
        const group = byBase.get(base) || [];
        group.push(name);
        byBase.set(base, group);
      }
      for (const names of byBase.values()) {
        if (names.length < 2) continue;
        const withMbid = names.filter((name) => extractNamingMbid(name));
        const withoutMbid = names.filter((name) => !extractNamingMbid(name));
        if (withMbid.length === 0 || withoutMbid.length === 0) continue;
        const imported = withMbid.some((name) => this.directoryHasTrackedMedia(path.join(artistDir, name), true));
        if (!imported) continue;
        for (const leftoverName of withoutMbid) {
          const leftoverDir = path.join(artistDir, leftoverName);
          if (this.directoryHasTrackedMedia(leftoverDir, true)) continue;
          const result = this.wipeDirectoryContents(leftoverDir, root);
          deleted += result.deleted;
          missing += result.missing;
          errors += result.errors;
        }
      }
    }

    return { deleted, missing, errors };
  }

  private static wipeDirectoryContents(
    directory: string,
    libraryRoot: string,
  ): { deleted: number; missing: number; errors: number } {
    if (!fs.existsSync(directory)) return { deleted: 0, missing: 0, errors: 0 };
    let deleted = 0;
    let missing = 0;
    let errors = 0;
    try {
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        try {
          if (entry.isDirectory()) {
            const nested = this.wipeDirectoryContents(fullPath, libraryRoot);
            deleted += nested.deleted;
            missing += nested.missing;
            errors += nested.errors;
            continue;
          }
          db.prepare("DELETE FROM UnmappedFiles WHERE file_path = ?").run(fullPath);
          if (this.deleteLeftoverPath(fullPath, libraryRoot)) deleted += 1;
          else missing += 1;
        } catch (error) {
          console.warn(`[TrackFiles] Failed leftover-folder delete ${fullPath}:`, error);
          errors += 1;
        }
      }
      removeEmptyParents(directory, libraryRoot);
    } catch (error) {
      console.warn(`[TrackFiles] Failed leftover-folder sweep of ${directory}:`, error);
      errors += 1;
    }
    return { deleted, missing, errors };
  }

  /**
   * After tracked unmonitored files are gone, wipe leftover extras (duplicate
   * mp3s, unmapped media) in those edition folders when no monitored-edition
   * audio remains there.
   */
  private static pruneUntrackedMediaInUnmonitoredEditionFolders(
    artistId: string,
  ): { deleted: number; missing: number; errors: number } {
    const artistMetadataId = resolveArtistMetadataId(artistId);
    if (artistMetadataId == null) return { deleted: 0, missing: 0, errors: 0 };
    const rows = db.prepare(`
      SELECT lf.file_path, lf.library_root, lf.library_id, lf.album_edition_id
      FROM TrackFiles lf
      WHERE lf.artist_metadata_id = ?
        AND lf.file_type IN ('track', 'video')
        AND lf.album_edition_id IS NOT NULL
        AND lf.library_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM LibraryEditions monitored
          WHERE monitored.library_id = lf.library_id
            AND monitored.edition_id = lf.album_edition_id
        )
    `).all(artistMetadataId) as Array<{
      file_path: string;
      library_root: string;
      library_id: number;
      album_edition_id: number;
    }>;

    const directories = new Map<string, { directory: string; libraryRoot: string }>();
    for (const row of rows) {
      const resolved = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
      });
      const directory = path.dirname(resolved);
      if (this.directoryHasMonitoredAudio(directory)) continue;
      directories.set(normalizeResolvedPath(directory), { directory, libraryRoot: row.library_root });
    }

    let deleted = 0;
    let missing = 0;
    let errors = 0;
    for (const { directory, libraryRoot } of directories.values()) {
      if (!fs.existsSync(directory)) continue;
      const caseInsensitive = process.platform === "win32" || isCaseInsensitivePath(directory);
      const normalizedDir = normalizeComparablePath(directory, caseInsensitive);
      const comparableCol = comparablePathColumnSql("file_path", caseInsensitive);
      const bounds = this.directorySqlPrefixBounds(directory, caseInsensitive);
      const trackedRows = (bounds
        ? db.prepare(`
            SELECT file_path FROM TrackFiles
            WHERE ${comparableCol} >= ? AND ${comparableCol} < ?
          `).all(bounds.lower, bounds.upper)
        : db.prepare(`SELECT file_path FROM TrackFiles`).all()) as Array<{ file_path: string }>;
      const tracked = new Set(
        trackedRows
          .filter((row) => normalizeComparablePath(path.dirname(row.file_path), caseInsensitive) === normalizedDir)
          .map((row) => normalizeResolvedPath(row.file_path, caseInsensitive)),
      );
      try {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const fullPath = path.join(directory, entry.name);
          if (tracked.has(normalizeResolvedPath(fullPath, caseInsensitive))) continue;
          const ext = path.extname(entry.name).toLowerCase();
          if (!this.LEFTOVER_MEDIA_EXTENSIONS.has(ext)) continue;
          try {
            if (this.deleteLeftoverPath(fullPath, libraryRoot)) deleted += 1;
            else missing += 1;
          } catch (error) {
            console.warn(`[TrackFiles] Failed untracked extra delete ${fullPath}:`, error);
            errors += 1;
          }
        }
      } catch (error) {
        console.warn(`[TrackFiles] Failed untracked extra sweep of ${directory}:`, error);
        errors += 1;
      }
    }
    return { deleted, missing, errors };
  }

  /**
   * After an Album or Edition is unmonitored, delete its library files when
   * "Remove unmonitored files" is on. Album-toggle, track-toggle, edition
   * removal, and housekeeping all go through here so extras in that folder
   * leave with the TrackFiles instead of surviving as orphan ExtraFiles.
   */
  static pruneUnmonitoredForReleaseGroup(
    releaseGroupMbid: string,
    options?: { immediate?: boolean; editionIds?: readonly number[] },
  ): {
    deleted: number; missing: number; errors: number;
  } {
    if (getConfigSection("monitoring")?.remove_unmonitored_files !== true) {
      return { deleted: 0, missing: 0, errors: 0 };
    }
    const artist = db.prepare(`
      SELECT CAST(artist.mbid AS TEXT) AS id, album.id AS release_group_id
      FROM Albums album
      JOIN ArtistMetadata artist ON artist.mbid = album.artist_mbid
      WHERE album.mbid = ?
      LIMIT 1
    `).get(releaseGroupMbid) as { id?: string; release_group_id?: number } | undefined;
    if (!artist?.id || artist.release_group_id == null) {
      return { deleted: 0, missing: 0, errors: 0 };
    }
    return this.pruneUnmonitoredFiles(artist.id, {
      mode: options?.immediate ? "immediate" : "coverage",
      releaseGroupIds: [artist.release_group_id],
      editionIds: options?.editionIds,
      filesOnly: true,
    });
  }

  /**
   * After a successful import, delete unmonitored files whose recordings this
   * import covered. Does not scan the artist folder.
   */
  static async settleImportedRecordings(recordingIds: readonly number[]): Promise<void> {
    if (getConfigSection("monitoring")?.remove_unmonitored_files !== true) return;
    const ids = [...new Set(recordingIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (ids.length === 0) return;
    const artists = db.prepare(`
      SELECT DISTINCT artist.mbid AS mbid
      FROM TrackFiles file
      JOIN ArtistMetadata artist ON artist.id = file.artist_metadata_id
      WHERE file.recording_id IN ${SQL_JSON_LIST}
         OR file.canonical_recording_mbid IN (
           SELECT recording.mbid FROM Recordings recording
           WHERE recording.id IN ${SQL_JSON_LIST}
             AND recording.mbid IS NOT NULL
         )
    `).all(jsonList(ids), jsonList(ids)) as Array<{ mbid: string }>;
    for (const artist of artists) {
      if (!artist.mbid) continue;
      // Ungated deletes fail at once while a worker holds the shared writer.
      await withSqliteWriteGate(() => this.pruneUnmonitoredFiles(artist.mbid, {
        mode: "coverage",
        recordingIds: ids,
        filesOnly: true,
      }), "import:unmonitored-settlement");
    }
  }

  /**
   * Read-only: what "Remove unmonitored files" would delete right now, as
   * library track files grouped by album folder and split into compilation
   * and other releases. Folder sweeps of untracked leftovers are not counted.
   */
  static previewUnmonitoredFiles(sampleSize = 25): {
    artists: number;
    files: number;
    folders: number;
    compilationFolders: number;
    otherFolders: number;
    /** Folders whose album curation still keeps through another edition. */
    keptAlbumFolders: number;
    samples: { compilation: string[]; other: string[]; keptAlbum: string[] };
  } {
    const keptAlbum = db.prepare(`
      SELECT 1
      FROM TrackFiles lf
      JOIN AlbumEditions owned ON owned.id = lf.album_edition_id
      JOIN AlbumEditions sibling ON sibling.release_group_id = owned.release_group_id
      JOIN LibraryEditions monitored ON monitored.edition_id = sibling.id AND monitored.library_id = lf.library_id
      WHERE lf.id = ?
      LIMIT 1
    `);
    const keptFolders = new Set<string>();
    const artists = db.prepare(`
      SELECT a.mbid AS id
      FROM ArtistMetadata a
      WHERE ${buildLibraryArtistMonitoredExistsSql("a")}
    `).all() as Array<{ id: string }>;
    const secondaryTypes = db.prepare(`
      SELECT release_group.secondary_types
      FROM TrackFiles lf
      JOIN Albums release_group ON release_group.id = COALESCE(
        lf.release_group_id,
        (SELECT edition.release_group_id FROM AlbumEditions edition WHERE edition.id = lf.album_edition_id)
      )
      WHERE lf.id = ?
    `);
    const folders = new Map<string, boolean>();
    let files = 0;
    let artistCount = 0;
    for (const artist of artists) {
      if (!isArtistLibraryMonitored(artist.id)) continue;
      const candidates = this.selectUnmonitoredFileRows(artist.id);
      const decisions = classifyUnmonitoredFileDeletes(db, candidates.map((row) => row.id), {
        mode: "coverage",
        dryRun: true,
      });
      const deleteIds = new Set(decisions.filter((decision) => decision.delete).map((decision) => decision.id));
      const rows = candidates.filter((row) => deleteIds.has(row.id));
      if (rows.length === 0) continue;
      artistCount += 1;
      for (const row of rows) {
        files += 1;
        const folder = path.dirname(row.file_path);
        if (!keptFolders.has(folder) && keptAlbum.get(row.id)) keptFolders.add(folder);
        if (folders.get(folder) === true) continue;
        const types = (secondaryTypes.get(row.id) as { secondary_types?: string | null } | undefined)?.secondary_types;
        folders.set(folder, /compilation|dj-mix|mixtape/i.test(String(types || "")));
      }
    }
    const compilation = [...folders].filter(([, c]) => c).map(([f]) => f);
    const other = [...folders].filter(([, c]) => !c).map(([f]) => f);
    return {
      artists: artistCount,
      files,
      folders: folders.size,
      compilationFolders: compilation.length,
      otherFolders: other.length,
      keptAlbumFolders: keptFolders.size,
      samples: {
        compilation: compilation.slice(0, sampleSize),
        other: other.slice(0, sampleSize),
        keptAlbum: [...keptFolders].slice(0, sampleSize),
      },
    };
  }

  static async pruneUnmonitoredFilesForMonitoredArtists(options?: {
    isCancelled?: () => boolean;
    isTimedOut?: () => boolean;
    yieldToEventLoop?: () => Promise<void>;
  }): Promise<{ artists: number; deleted: number; missing: number; errors: number }> {
    if (getConfigSection("monitoring")?.remove_unmonitored_files !== true) {
      return { artists: 0, deleted: 0, missing: 0, errors: 0 };
    }
    const artists = db.prepare(`
      SELECT a.mbid AS id
      FROM ArtistMetadata a
      WHERE ${buildLibraryArtistMonitoredExistsSql("a")}
    `).all() as Array<{ id: string }>;
    let deleted = 0;
    let missing = 0;
    let errors = 0;
    for (const artist of artists) {
      if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
      if (options?.isTimedOut?.()) break;
      if (options?.yieldToEventLoop) {
        await options.yieldToEventLoop();
      } else {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const result = await withSqliteWriteGate(() => this.pruneUnmonitoredFiles(artist.id), "housekeeping:prune-artist");
      deleted += result.deleted;
      missing += result.missing;
      errors += result.errors;
    }
    return { artists: artists.length, deleted, missing, errors };
  }

  /**
   * Remove library files whose type is disabled in the current metadata settings.
   * For example, if save_album_cover is false, delete all 'cover' files for albums.
   * If save_lyrics is false, delete all 'lyrics' files. Etc.
   *
   * This ensures that toggling a metadata setting off cleans up existing files,
   * and is also useful after importing from another library that had different settings.
   */
  static pruneDisabledMetadataFiles(artistId: string): { deleted: number; missing: number; errors: number } {
    const metadataConfig = getConfigSection("metadata");
    const sidecarArtistKey = resolveArtistMbid(artistId) ?? artistId;

    const rows: Array<{
      id: number;
      artist_metadata_id: number;
      album_id: number | null;
      media_id: number | null;
      file_type: string;
      quality: string | null;
      file_path: string;
      library_root: string;
      tableName: "MetadataFiles" | "LyricFiles";
    }> = [];

    // Check MetadataFiles
    const metaSelectors: string[] = [];
    if (!metadataConfig.save_album_cover) {
      metaSelectors.push("(file_type = 'cover' AND (canonical_release_group_mbid IS NOT NULL OR canonical_release_mbid IS NOT NULL OR provider_entity_type = 'album')) OR file_type = 'video_cover'");
    }
    if (!metadataConfig.save_artist_picture) {
      metaSelectors.push(`
        file_type = 'cover'
        AND canonical_release_group_mbid IS NULL
        AND canonical_release_mbid IS NULL
        AND canonical_track_mbid IS NULL
        AND canonical_recording_mbid IS NULL
        AND track_file_id IS NULL
        AND (
          provider_entity_type IS NULL
          OR provider_entity_type = 'artist'
        )
      `);
    }
    if (!metadataConfig.save_video_thumbnail) {
      metaSelectors.push("file_type = 'video_thumbnail'");
    }
    if (!metadataConfig.save_nfo) {
      metaSelectors.push("file_type = 'nfo'");
    }

    if (metaSelectors.length > 0) {
      const metaRows = db.prepare(`
        SELECT id AS id,
          artist_id AS artist_metadata_id,
          COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
          COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
          file_type AS file_type,
          NULL AS quality,
          file_path AS file_path,
          library_root AS library_root
        FROM MetadataFiles
        WHERE artist_id = ? AND (${metaSelectors.join(" OR ")})
      `).all(sidecarArtistKey) as any[];

      for (const row of metaRows) {
        rows.push({ ...row, tableName: "MetadataFiles" });
      }
    }

    // Check LyricFiles
    if (!metadataConfig.save_lyrics) {
      const lyricRows = db.prepare(`
        SELECT id AS id,
          artist_id AS artist_metadata_id,
          COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
          COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
          'lyrics' AS file_type,
          quality AS quality,
          file_path AS file_path,
          library_root AS library_root
        FROM LyricFiles
        WHERE artist_id = ?
      `).all(sidecarArtistKey) as any[];

      for (const row of lyricRows) {
        rows.push({ ...row, tableName: "LyricFiles" });
      }
    }

    if (rows.length === 0) {
      return { deleted: 0, missing: 0, errors: 0 };
    }

    let deleted = 0;
    let missing = 0;
    let errors = 0;

    for (const row of rows) {
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
      });
      const exists = fs.existsSync(resolvedFilePath);
      if (exists) {
        try {
          fs.rmSync(resolvedFilePath, { force: true });
          deleted++;
        } catch (error) {
          console.warn(`[${row.tableName}] Failed to delete disabled metadata file ${resolvedFilePath}:`, error);
          errors++;
          continue;
        }
      } else {
        missing++;
      }

      db.prepare(`DELETE FROM ${row.tableName} WHERE id = ?`).run(row.id);

      try {
        recordHistoryEvent({
          artistId: row.artist_metadata_id,
          albumId: row.album_id,
          mediaId: row.media_id,
          libraryFileId: row.id,
          eventType: HISTORY_EVENT_TYPES.TrackFileDeleted,
          quality: row.quality,
          data: {
            deletedPath: resolvedFilePath,
            fileType: row.file_type,
            missing: !exists,
          },
        });
      } catch (historyError) {
        console.warn(`[${row.tableName}] Failed to record disabled metadata prune history for row ${row.id}:`, historyError);
      }

      this.emitFileDeleted({
        libraryFileId: row.id,
        artistId: row.artist_metadata_id,
        albumId: row.album_id,
        mediaId: row.media_id,
        fileType: row.file_type,
        filePath: resolvedFilePath,
        libraryRoot: row.library_root,
        quality: row.quality,
        reason: "prune-disabled-metadata",
        missing: !exists,
      });

      const root = resolveLibraryRootPath(row.library_root, row.file_path);

      if (root) {
        removeEmptyParents(path.dirname(resolvedFilePath), root);
      }
    }

    if (deleted > 0 || missing > 0) {
      console.log(`[Metadata/LyricFiles] Disabled metadata cleanup for artist ${artistId}: ${deleted} deleted, ${missing} already missing`);
    }

    return { deleted, missing, errors };
  }

}
