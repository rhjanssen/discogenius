import { settleImportedRecordings } from "./unmonitored-file-settlement.js";
import fs from "fs";
import path from "path";
import { db, isSqliteBusyError, withSqliteWriteGate } from "../../database.js";
import { OrganizerService, type OrganizeResult } from "./organizer.js";
import {
    updateAlbumDownloadStatus,
    updateArtistDownloadStatusFromMedia,
} from "../download/download-state.js";
import {
    AudioTagService,
    isAudioTagMaintenanceEnabled,
    type RetagApplyResult,
} from "./audio-tag-service.js";
import { removeInterruptedRewrites } from "./media-file-rewrite.js";
import { VideoTagService } from "./video-tag-service.js";
import { getDownloadWorkspacePath, validateDownloadWorkspacePath } from "../download/download-routing.js";
import { getExistingLibraryFiles } from "../download/download-recovery.js";
import { clearOfferBugsForImportedMedia } from "../download/offer-availability.js";
import { HISTORY_EVENT_TYPES, recordHistoryEvent } from "../commands/history-events.js";
import {type CommandModelOf} from "../commands/command-model.js";
import type { DownloadTrackOffer, EnrichImportedFilesCommand } from "../commands/command-bodies.js";
import {CommandNames} from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { MetadataIdentityService } from "../metadata/metadata-identity-service.js";
import { ArtistStatisticsService } from "../music/artist-statistics-service.js";
import { ProviderTrackTagSupplementService } from "./provider-track-tag-supplement-service.js";
import { TrackLyricsMaterializer, type TrackLyricsMaterializeResult } from "./track-lyrics-materializer.js";
import { removeEmptyParents } from "./library-files.js";
import { Config } from "../config/config.js";
import {
    decideImportedQuality,
    QualityProfileRepository,
    type ImportQualityDecision,
} from "../music/quality-profile-policy.js";
import { classifyNeutralAudio } from "../providers/provider-quality.js";
import { isSpatialAudioQuality } from "../../utils/spatial-audio.js";
import { addArtistOfChosenAlbum } from "../music/library-album-monitoring.js";
import { evaluateAcquisitionDownload } from "../music/acquisition-download-command.js";
import { ensurePlayableAudio, findVideoDamage } from "./audio-damage.js";
import { deriveQuality, parseAudioFile } from "./audioUtils.js";
import { transcodeForQualityProfile } from "./quality-profile-transcoder.js";
import { losslessStorageEnabled, repackStagedLosslessAsFlac, type CarriedReplayGain } from "./lossless-flac-encoder.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { recordArtworkMaterializeFollowUp } from "../metadata/artwork-materialize-followup.js";

type ImportDownloadJob = CommandModelOf<typeof CommandNames.ImportDownload>;

/** YouTube also downloads exact plan URLs for album-mode jobs. */
function downloadsSelectedOffers(payload: { acquisitionMode?: string | null; provider?: string }): boolean {
    return payload.acquisitionMode === 'trackOffers' || payload.provider === 'youtube-music';
}

/** A selected track subset need not cover its provider's entire edition. */
export function expectedImportedTrackCount(payload: Pick<ImportDownloadJob['payload'], 'acquisitionMode' | 'trackOffers'> & { provider?: string }, providerCount: number | undefined): number | undefined {
    return downloadsSelectedOffers(payload) && Array.isArray(payload.trackOffers) && payload.trackOffers.length > 0
        ? new Set(payload.trackOffers.map(offer => `${offer.provider}:${offer.providerTrackId}`)).size
        : providerCount;
}

/** Full-album provenance is not exhaustive unless the backend downloads exact offers. */
export function offeredImportShortfall(options: {
  type?: string;
  acquisitionMode?: string | null;
  provider?: string;
  processedCount: number;
  trackOfferCount: number;
}): boolean {
  return options.type === "album"
    && downloadsSelectedOffers(options)
    && options.trackOfferCount > 0
    && options.processedCount < options.trackOfferCount;
}

async function rememberImportTouchedFiles(commandId: number, fileIds: readonly number[]): Promise<void> {
    const ids = Array.from(new Set(
        fileIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0),
    ));
    if (ids.length === 0) return;
    await withSqliteWriteGate(() => {
        const current = CommandQueueManager.get(commandId);
        if (!current || current.status !== "started") return;
        const payload = (current.payload ?? {}) as Record<string, any>;
        const handoff = payload.downloadImportHandoff && typeof payload.downloadImportHandoff === "object"
            ? payload.downloadImportHandoff
            : {};
        CommandQueueManager.updateState(commandId, {
            workerId: current.worker_id || undefined,
            payloadPatch: {
                downloadImportHandoff: {
                    ...handoff,
                    importTouchedFileIds: ids,
                },
            } as any,
        });
    }, "import:touched-files");
}

/** Durable point of no return: from here the import changes the staged files or
 * the library. A worker killed before this mark is replayed on restart instead
 * of failed closed. */
async function markImportLibraryMutationStarted(commandId: number): Promise<void> {
    await withSqliteWriteGate(() => {
        const current = CommandQueueManager.get(commandId);
        if (!current || current.status !== "started") return;
        const payload = (current.payload ?? {}) as Record<string, any>;
        const handoff = payload.downloadImportHandoff && typeof payload.downloadImportHandoff === "object"
            ? payload.downloadImportHandoff
            : null;
        if (!handoff || handoff.libraryMutationStartedAt) return;
        CommandQueueManager.updateState(commandId, {
            workerId: current.worker_id || undefined,
            payloadPatch: {
                downloadImportHandoff: { ...handoff, libraryMutationStartedAt: new Date().toISOString() },
            } as any,
        });
    }, "import:mutation-start");
}

export type UnorganizedTrackGap = {
  position: string | null;
  title: string | null;
  providerId: string;
  cause: string;
};

function mergeOrganizeTrackGaps(
  organized: readonly UnorganizedTrackGap[] | undefined,
  missing: readonly UnorganizedTrackGap[],
): UnorganizedTrackGap[] {
  const byId = new Map<string, UnorganizedTrackGap>();
  for (const gap of missing) byId.set(gap.providerId, gap);
  for (const gap of organized || []) byId.set(gap.providerId, gap);
  return Array.from(byId.values());
}

/** One row per offered track the organizer did not place. Cause text is recorded, not repaired. */
export function listUnorganizedTrackGaps(
  offers: readonly { provider: string; providerTrackId: string; title?: string | null; trackNum?: number | null; volumeNum?: number | null }[],
  processedTrackIds: readonly string[],
  cause = "not organized",
): UnorganizedTrackGap[] {
  const processed = new Set(processedTrackIds.map(String));
  const seen = new Set<string>();
  const gaps: UnorganizedTrackGap[] = [];
  for (const offer of offers) {
    const providerId = `${offer.provider}:${offer.providerTrackId}`;
    if (processed.has(String(offer.providerTrackId)) || seen.has(providerId)) continue;
    seen.add(providerId);
    gaps.push({
      position: offer.trackNum != null ? `${offer.volumeNum ?? 1}-${offer.trackNum}` : null,
      title: offer.title ? String(offer.title) : null,
      providerId,
      cause,
    });
  }
  return gaps;
}

export type ImportTrackResult = {
  title: string;
  trackNum?: number;
  volumeNum?: number;
  status: "queued" | "downloading" | "completed" | "error" | "skipped";
  importStatus: "imported" | "missing" | "failed";
  reason?: string;
  providerTrackId?: string;
};

/**
 * Build per-track import results (`imported` / `missing` / `failed` + reason)
 * for history events and queue API responses.
 */
export function buildImportTrackResults(params: {
  processedTrackIds: readonly string[];
  trackGaps?: readonly UnorganizedTrackGap[];
  trackOffers?: readonly {
    provider?: string;
    providerTrackId: string;
    title?: string | null;
    trackNum?: number | null;
    volumeNum?: number | null;
  }[];
  existingTracks?: readonly {
    title?: string;
    trackNum?: number;
    volumeNum?: number;
    status?: string;
    reason?: string;
    providerTrackId?: string;
  }[];
}): ImportTrackResult[] {
  const processed = new Set(params.processedTrackIds.map(String));
  const gapById = new Map<string, UnorganizedTrackGap>();
  for (const gap of params.trackGaps || []) {
    const raw = String(gap.providerId || "").trim();
    if (!raw) continue;
    gapById.set(raw, gap);
    const colonIdx = raw.indexOf(":");
    if (colonIdx >= 0 && colonIdx + 1 < raw.length) {
      gapById.set(raw.slice(colonIdx + 1), gap);
    }
  }

  const existingReasonById = new Map<string, string>();
  for (const track of params.existingTracks || []) {
    const id = track.providerTrackId ? String(track.providerTrackId).trim() : "";
    if (id && track.reason) {
      existingReasonById.set(id, track.reason);
    }
  }

  const results: ImportTrackResult[] = [];
  const seenIds = new Set<string>();

  const offers = params.trackOffers || [];
  if (offers.length > 0) {
    for (const offer of offers) {
      const trackId = String(offer.providerTrackId);
      const compositeId = offer.provider ? `${offer.provider}:${trackId}` : trackId;
      if (seenIds.has(trackId)) continue;
      seenIds.add(trackId);
      const title = offer.title ? String(offer.title) : `Track ${offer.trackNum ?? trackId}`;
      const base = {
        title,
        ...(offer.trackNum != null ? { trackNum: offer.trackNum } : {}),
        ...(offer.volumeNum != null ? { volumeNum: offer.volumeNum } : {}),
        providerTrackId: trackId,
      };
      if (processed.has(trackId)) {
        results.push({ ...base, status: "completed", importStatus: "imported" });
      } else {
        const gap = gapById.get(compositeId) ?? gapById.get(trackId);
        if (gap) {
          results.push({ ...base, status: "error", importStatus: "failed", reason: gap.cause });
        } else {
          results.push({
            ...base,
            status: "skipped",
            importStatus: "missing",
            reason: existingReasonById.get(trackId) ?? "Not downloaded / missing from staging",
          });
        }
      }
    }
  } else if ((params.existingTracks || []).length > 0) {
    for (const track of params.existingTracks || []) {
      const trackId = track.providerTrackId ? String(track.providerTrackId).trim() : undefined;
      if (trackId) {
        if (seenIds.has(trackId)) continue;
        seenIds.add(trackId);
      }
      const title = track.title || (track.trackNum != null ? `Track ${track.trackNum}` : "Unknown Track");
      const base = {
        title,
        ...(track.trackNum != null ? { trackNum: track.trackNum } : {}),
        ...(track.volumeNum != null ? { volumeNum: track.volumeNum } : {}),
        ...(trackId ? { providerTrackId: trackId } : {}),
      };
      if (trackId && processed.has(trackId)) {
        results.push({ ...base, status: "completed", importStatus: "imported" });
      } else if (trackId && gapById.has(trackId)) {
        const gap = gapById.get(trackId)!;
        results.push({ ...base, status: "error", importStatus: "failed", reason: gap.cause });
      } else if (track.status === "completed") {
        results.push({ ...base, status: "completed", importStatus: "imported" });
      } else if (track.status === "error") {
        results.push({
          ...base,
          status: "error",
          importStatus: "failed",
          reason: track.reason ?? "Download or import failed",
        });
      } else {
        results.push({
          ...base,
          status: "skipped",
          importStatus: "missing",
          reason: track.reason ?? "Not downloaded / missing from staging",
        });
      }
    }
  } else {
    for (const trackId of params.processedTrackIds) {
      if (seenIds.has(trackId)) continue;
      seenIds.add(trackId);
      results.push({
        title: `Track ${trackId}`,
        providerTrackId: trackId,
        status: "completed",
        importStatus: "imported",
      });
    }
    for (const gap of params.trackGaps || []) {
      const raw = String(gap.providerId || "").trim();
      const colonIdx = raw.indexOf(":");
      const trackId = colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw;
      if (seenIds.has(trackId)) continue;
      seenIds.add(trackId);
      results.push({
        title: gap.title || `Track ${trackId}`,
        providerTrackId: trackId,
        status: "error",
        importStatus: "failed",
        reason: gap.cause,
      });
    }
  }

  return results;
}

/** Offered tracks the organizer did not place, labelled for logs and history. */
export function describeUnorganizedTrackOffers(
    offers: readonly { provider: string; providerTrackId: string; title?: string; trackNum?: number | null; volumeNum?: number | null }[],
    processedTrackIds: readonly string[],
): string[] {
    const processed = new Set(processedTrackIds.map(String));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const offer of offers) {
        const key = `${offer.provider}:${offer.providerTrackId}`;
        if (processed.has(String(offer.providerTrackId)) || seen.has(key)) continue;
        seen.add(key);
        const position = offer.trackNum != null ? `${offer.volumeNum ?? 1}-${offer.trackNum} ` : "";
        out.push(`${position}${offer.title ? `"${offer.title}" ` : ""}(${key})`);
    }
    return out;
}

function importedLibraryFileIds(organizeResult: OrganizeResult): number[] {
    return Array.from(new Set(
        Object.values(organizeResult.importedTrackFileIds || {})
            .map((id) => Number(id))
            .filter((id) => Number.isInteger(id) && id > 0),
    ));
}

export function assertImportedAudioTagsApplied(
    result: RetagApplyResult,
    context: string,
): void {
    if (result.missing === 0 && result.errors.length === 0) return;
    const firstError = result.errors[0]?.error;
    const details = [
        result.missing > 0 ? `${result.missing} file(s) missing` : "",
        result.errors.length > 0 ? `${result.errors.length} write or verification error(s)` : "",
        firstError ? `first error: ${firstError}` : "",
    ].filter(Boolean).join(", ");
    throw new Error(`[ImportDownload] Canonical audio tags were not applied for ${context}: ${details}`);
}

/**
 * The destination edition's artwork must be in MediaCover before tag write.
 * Organizer and embed both read that cache; if it is empty they leave the
 * downloader's cover (Apple 540px covr, tiddl album art) on the library copy.
 * Fetch/store via the same resolver the UI uses, then rewrite dest cover.jpg
 * from that cache so folder sidecar and embed agree.
 */
export async function ensureDestAlbumArtworkForFileIds(
    fileIds: readonly number[],
    onFileStart?: (index: number, total: number) => void,
): Promise<void> {
    const ids = Array.from(new Set(
        fileIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0),
    ));
    if (ids.length === 0) return;

    const rows = db.prepare(`
        SELECT canonical_release_mbid AS release_mbid, album_edition_id, library_id,
               file_path, library_root, relative_path
        FROM TrackFiles
        WHERE id IN ${SQL_JSON_LIST}
          AND file_type = 'track'
    `).all(jsonList(ids)) as Array<{
        release_mbid: string | null;
        album_edition_id: number | null;
        library_id: number | null;
        file_path: string;
        library_root: string | null;
        relative_path: string | null;
    }>;

    const {
        albumMbidForEdition,
        discardEditionCoverIfDuplicateOfAlbum,
        releaseGroupHasMultipleMonitoredEditions,
        resolveAlbumArtwork,
        resolveEditionArtwork,
    } = await import("../metadata/media-cover-service.js");
    const { materializeMediaCoverToFile } = await import("../metadata/media-cover-materialization.js");
    const { resolveStoredLibraryPath } = await import("./library-paths.js");
    const { getConfigSection } = await import("../config/config.js");
    const metadataConfig = getConfigSection("metadata");
    const coverName = metadataConfig.album_cover_name || "cover.jpg";

    const editions = new Map<string, { releaseMbid: string; libraryId: number | null }>();
    const sidecars: Array<{ releaseMbid: string; outputPath: string }> = [];
    for (const row of rows) {
        const releaseMbid = String(row.release_mbid || "").trim();
        if (!releaseMbid) continue;
        editions.set(`${row.library_id ?? ""}:${row.album_edition_id ?? releaseMbid}`, {
            releaseMbid,
            libraryId: row.library_id,
        });
        const resolved = resolveStoredLibraryPath({
            filePath: row.file_path,
            libraryRoot: row.library_root,
            relativePath: row.relative_path,
        });
        if (!resolved) continue;
        if (metadataConfig.save_album_cover) {
            sidecars.push({ releaseMbid, outputPath: path.join(path.dirname(resolved), coverName) });
        }
    }

    const resolvedCovers = new Set<string>();
    const failures: string[] = [];
    const stepTotal = Math.max(1, editions.size + sidecars.length);
    let step = 0;
    const tick = (): void => {
        step += 1;
        onFileStart?.(step, stepTotal);
    };
    for (const { releaseMbid, libraryId } of editions.values()) {
        tick();
        try {
            const albumMbid = albumMbidForEdition(releaseMbid);
            if (albumMbid) {
                const albumUrl = await resolveAlbumArtwork({ albumMbid });
                if (albumUrl) resolvedCovers.add(releaseMbid);
            }
            if (albumMbid && releaseGroupHasMultipleMonitoredEditions(albumMbid)) {
                const editionUrl = await resolveEditionArtwork({ releaseMbid, libraryId });
                if (editionUrl) {
                    discardEditionCoverIfDuplicateOfAlbum(releaseMbid, albumMbid);
                    resolvedCovers.add(releaseMbid);
                }
            }
        } catch (error) {
            failures.push(`edition ${releaseMbid}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    for (const { releaseMbid, outputPath } of sidecars) {
        tick();
        try {
            let result = await materializeMediaCoverToFile({
                entityId: releaseMbid,
                coverEntity: "Edition",
                coverTypes: "cover",
                outputPath,
            });
            if (result === "missing") {
                const albumMbid = albumMbidForEdition(releaseMbid);
                if (albumMbid) {
                    result = await materializeMediaCoverToFile({
                        entityId: albumMbid,
                        coverEntity: "Album",
                        coverTypes: "cover",
                        outputPath,
                    });
                }
            }
            // A locked database records its own follow-up and must not fail the import.
            if (result === "deferred") continue;
            if (resolvedCovers.has(releaseMbid) && result === "missing") {
                failures.push(`edition ${releaseMbid}: resolved artwork was not present in the media-cover cache`);
            }
        } catch (error) {
            if (isSqliteBusyError(error)) {
                recordArtworkMaterializeFollowUp({
                    entityId: releaseMbid,
                    coverEntity: "Edition",
                    coverTypes: ["cover"],
                    outputPath,
                    reason: "database is locked",
                });
                continue;
            }
            failures.push(`${outputPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    // Artwork is decoration on imported media. The audio is already in place
    // and tracked, so a cover problem is reported and left to the metadata
    // backfill instead of failing (and later re-downloading) the whole album.
    for (const failure of failures) {
        console.warn(`[ImportDownload] Album artwork not materialized; import kept: ${failure}`);
    }
}

/**
 * Import tagging reads Albums.genres. The artist-summary upsert does not write
 * genres; only full release-group detail does. Hydrate any dest album whose
 * genres are still empty so the tagger sees catalog genres, not the downloader's
 * leftover single genre. Does not change the tagger.
 */
export async function ensureAlbumCatalogGenresForFileIds(fileIds: readonly number[]): Promise<void> {
    const ids = Array.from(new Set(
        fileIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0),
    ));
    if (ids.length === 0) return;

    const rows = db.prepare(`
        SELECT DISTINCT
          album.mbid AS mbid,
          album.artist_mbid AS artistMbid,
          album.genres AS genres
        FROM TrackFiles file
        JOIN Albums album ON album.mbid = file.canonical_release_group_mbid
        WHERE file.id IN ${SQL_JSON_LIST}
          AND file.file_type = 'track'
          AND album.mbid IS NOT NULL
    `).all(jsonList(ids)) as Array<{ mbid: string; artistMbid: string | null; genres: string | null }>;

    const missing = rows.filter((row) => {
        const raw = String(row.genres || "").trim();
        return !raw || raw === "[]" || raw === "null";
    });
    if (missing.length === 0) return;

    const { servarrMetadata } = await import("../metadata/servarr-metadata.js");
    const byArtist = new Map<string, string[]>();
    for (const row of missing) {
        const artistMbid = String(row.artistMbid || "").trim();
        const mbid = String(row.mbid || "").trim();
        if (!artistMbid || !mbid) continue;
        const bucket = byArtist.get(artistMbid) ?? [];
        bucket.push(mbid);
        byArtist.set(artistMbid, bucket);
    }
    for (const [artistMbid, mbids] of byArtist) {
        try {
            await servarrMetadata.syncArtistReleaseGroups(artistMbid, mbids);
        } catch (error) {
            console.warn(`[ImportDownload] Failed to hydrate catalog genres for ${mbids.length} album(s) of ${artistMbid}:`, error);
        }
    }
}

export class ImportDownloadCancelledError extends Error {
    constructor(phase: string) {
        super(`Import cancelled at safe boundary: ${phase}`);
        this.name = "ImportDownloadCancelledError";
    }
}

export function isImportDownloadCancelledError(error: unknown): error is ImportDownloadCancelledError {
    return error instanceof ImportDownloadCancelledError;
}

/**
 * Read the persisted cancellation marker as well as terminal/missing command
 * state. Command workers have their own JS heap, so the database marker is the
 * cross-thread half of cooperative import cancellation.
 */
export function isImportDownloadCancellationRequested(commandId: number): boolean {
    const command = CommandQueueManager.get(commandId);
    return !command
        || command.status !== "started"
        || command.payload.importCancellationRequested === true;
}

export type ImportDownloadState = {
    progress?: number;
    description?: string;
    currentFileNum?: number;
    totalFiles?: number;
    currentTrack?: string;
    currentTrackNum?: number | null;
    currentVolumeNum?: number | null;
    currentProviderTrackId?: string | null;
    trackProgress?: number;
    trackStatus?: "queued" | "downloading" | "completed" | "error" | "skipped";
    statusMessage?: string;
    state?: "queued" | "downloading" | "completed" | "failed" | "paused" | "importPending" | "importing" | "importFailed";
    /** Renews liveness without changing the displayed percent. Set at the start of each file. */
    subphaseTick?: boolean;
    outcome?: "ok" | "completedWithWarning";
    warningMessage?: string;
    primaryProvider?: string;
    fallbackProvider?: string;
    tracks?: ImportTrackResult[];
};

type ImportHistoryContext = {
    artistId: string | null;
    albumId: string | null;
    mediaId: string | null;
    quality: string | null;
};

type ImportHistoryContextRow = {
    artist_id?: string | null;
    album_id?: string | null;
    media_id?: string | null;
    quality?: string | null;
};

const MEDIA_EXTENSIONS = new Set([
    ".flac",
    ".mp3",
    ".m4a",
    ".mp4",
    ".aac",
    ".ogg",
    ".opus",
    ".wav",
    ".wma",
    ".ape",
    ".mp2",
    ".mkv",
    ".mov",
    ".webm",
    ".avi",
]);

const AUDIO_IMPORT_EXTENSIONS = new Set([
    ".flac", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".wma", ".ape", ".mp2",
]);

function listWorkspaceFiles(dir: string, extensions: ReadonlySet<string>): string[] {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase()))
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort((left, right) => left.localeCompare(right));
}

interface PreparedImportQuality {
    sourceQuality: string;
    importedQuality: string;
    /** ReplayGain the ALAC source carried before its FLAC repack. */
    replayGain?: CarriedReplayGain | null;
    /** True when the staged file was encoded as level-8 FLAC during import prep. */
    repackedToFlac?: boolean;
}

const VIDEO_IMPORT_EXTENSIONS = new Set([".mp4", ".mkv", ".mov", ".m4v", ".webm"]);

async function verifyVideoWorkspace(
    downloadPath: string,
    isCancelled?: () => boolean,
): Promise<void> {
    const files = listWorkspaceFiles(downloadPath, VIDEO_IMPORT_EXTENSIONS);
    let validCount = 0;
    let firstDamage: string | null = null;
    for (const filePath of files) {
        if (isCancelled?.()) throw new ImportDownloadCancelledError("video verification");
        const damage = await findVideoDamage(filePath);
        if (damage) {
            firstDamage ??= `Downloaded video ${path.basename(filePath)} is damaged and was not imported: ${damage}`;
            console.warn(`[ImportDownload] ${path.basename(filePath)} is damaged and was not imported: ${damage}`);
            fs.rmSync(filePath, { force: true });
            continue;
        }
        validCount += 1;
    }
    if (files.length > 0 && validCount === 0) {
        throw new Error(firstDamage ?? "No playable video files to import");
    }
}

async function prepareWorkspaceForLibraryProfile(
    downloadPath: string,
    libraryId: number,
    isCancelled?: () => boolean,
    onFile?: (index: number, total: number) => void,
): Promise<Map<string, PreparedImportQuality>> {
    const library = db.prepare(`
        SELECT quality_profile_id FROM Libraries WHERE id = ? AND enabled = 1
    `).get(libraryId) as { quality_profile_id: number } | undefined;
    if (!library) throw new Error(`Import library ${libraryId} is unavailable`);
    const profile = new QualityProfileRepository(db).get(library.quality_profile_id);
    const profileAllowsSpatial = profile.allowedQualities.has("spatial");
    const outcomes = new Map<string, PreparedImportQuality>();

    const files = listWorkspaceFiles(downloadPath, AUDIO_IMPORT_EXTENSIONS);
    const assessed: Array<{ filePath: string; decision: ImportQualityDecision }> = [];
    let damaged: string | null = null;
    let spatialRejected: string | null = null;
    for (const filePath of files) {
        if (isCancelled?.()) throw new ImportDownloadCancelledError("quality-profile conversion");
        const metrics = await parseAudioFile(filePath);
        const damage = await ensurePlayableAudio(filePath);
        if (damage) {
            // The rest of the album goes on; this track counts as not delivered.
            damaged ??= `Downloaded file ${path.basename(filePath)} is damaged and was not imported: ${damage}`;
            console.warn(`[ImportDownload] ${path.basename(filePath)} is damaged and was not imported: ${damage}`);
            fs.rmSync(filePath, { force: true });
            continue;
        }
        const legacyQuality = deriveQuality(path.extname(filePath), metrics);
        const normalizedQuality = isSpatialAudioQuality(legacyQuality)
            ? "spatial"
            : classifyNeutralAudio(legacyQuality);
        if (!metrics.codec || !normalizedQuality) {
            throw new Error(`Cannot verify audio quality for ${path.basename(filePath)} from its stream codec/profile`);
        }
        const decision = decideImportedQuality(profile, {
            quality: normalizedQuality,
            codec: metrics.codec,
            extension: path.extname(filePath),
            bitDepth: metrics.bitDepth,
            sampleRate: metrics.sampleRate,
            bitrate: metrics.bitrate,
            spatialFormat: normalizedQuality === "spatial" ? legacyQuality : null,
        });
        if (!profileAllowsSpatial && decision.sourceQuality === "spatial") {
            spatialRejected ??= `Source ${path.basename(filePath)} is spatial audio and cannot be imported into ${profile.name}`;
            console.warn(`[ImportDownload] ${spatialRejected}; skipping file`);
            fs.rmSync(filePath, { force: true });
            continue;
        }
        assessed.push({ filePath, decision });
    }

    /**
     * An album is one product, and a provider that has Atmos for fourteen of
     * fifteen tracks is normal. Rejecting the odd stereo track file-by-file
     * failed the entire album import, which leaves the spatial library with
     * nothing at all rather than with one track at a lower tier — and a gap in
     * an album nobody asked for is worse than an honest tier badge on one
     * track. Such a track belongs in this library by virtue of being on this
     * album; its real quality is still what gets recorded.
     *
     * The gate itself stays. If *nothing* here satisfies the profile then the
     * download was wrong for this library, and that is a failure worth having.
     * Spatial audio never fills a stereo-only library (rejected above).
     */
    const satisfying = assessed.filter(({ decision }) => decision.accepted && decision.importedQuality);
    const convertLossless = losslessStorageEnabled();
    if (satisfying.length === 0) {
        const first = assessed[0];
        throw new Error(
            first
                ? `Source ${path.basename(first.filePath)} does not satisfy ${profile.name}: ${first.decision.reason}`
                : spatialRejected ?? damaged ?? `No audio files to import for ${profile.name}`,
        );
    }
    for (let index = 0; index < assessed.length; index += 1) {
        const { filePath, decision } = assessed[index];
        onFile?.(index + 1, assessed.length);
        if (isCancelled?.()) throw new ImportDownloadCancelledError("quality-profile conversion");
        if (!decision.accepted || !decision.importedQuality) {
            console.warn(
                `[ImportDownload] ${path.basename(filePath)} does not satisfy ${profile.name} `
                + `(${decision.reason}); importing it anyway because the rest of the album does, `
                + "rather than leaving a hole in the album",
            );
            continue;
        }
        const { result, repacked } = await (async () => {
            const result = await transcodeForQualityProfile(filePath, decision, { isCancelled });
            return { result, repacked: convertLossless ? await repackStagedLosslessAsFlac(result.outputPath, { isCancelled }) : null };
        })().catch((error) => {
            // A stopped encoder reports its own error; the import was cancelled, not failed.
            throw isCancelled?.() ? new ImportDownloadCancelledError("quality-profile conversion") : error;
        });
        const outputPath = repacked?.outputPath ?? result.outputPath;
        const providerKey = path.basename(outputPath, path.extname(outputPath));
        outcomes.set(providerKey, {
            sourceQuality: decision.sourceQuality,
            importedQuality: decision.importedQuality,
            replayGain: repacked?.replayGain ?? null,
            repackedToFlac: repacked !== null,
        });
    }
    return outcomes;
}

/**
 * Attach each prepared quality decision to the exact TrackFiles row the organize
 * produced for that provider track.
 *
 * The previous version updated `WHERE provider_id = ?` with no provider and no
 * entity type, so a colliding id from another provider could be rewritten, and
 * `library_id IS NULL` let it adopt an arbitrary unassigned legacy row. Worse, an
 * outcome whose key did not match a processed id fell through to a POSITIONAL
 * fallback that zipped the two lists by index — silently stamping one track's
 * quality onto another track's file whenever the counts happened to agree.
 *
 * Both are gone. Every decision is applied by row id, the row is verified to be
 * the audio track file this operation touched, and anything unresolved or
 * ambiguous throws instead of guessing.
 */
export function persistPreparedImportQuality(
    libraryId: number,
    outcomes: ReadonlyMap<string, PreparedImportQuality>,
    organizeResult: OrganizeResult,
    provider: string | null,
): void {
    const importedTrackFileIds = organizeResult.importedTrackFileIds ?? {};
    const processed = new Set(organizeResult.processedTrackIds.map(String));

    // Decisions are prepared by scanning the download workspace, which can hold
    // debris from an earlier download that failed part-way (an Apple decrypt
    // error leaves its partial files behind). Those files are not ours, so a
    // decision keyed to one simply has nothing to apply — dropping it is the
    // whole correction. Failing the import instead let one stale file from a
    // previous operation abort an otherwise complete one: a real download of 12
    // tracks died reporting 18 unorganized ids spanning three providers.
    //
    // This does NOT relax the check below. What made the old positional
    // fallback dangerous was *guessing* which row a decision belonged to; a
    // decision for a track we organized but cannot resolve is still a bug and
    // still throws.
    const applicable = new Map<string, PreparedImportQuality>();
    const foreignKeys: string[] = [];
    for (const [key, outcome] of outcomes) {
        if (processed.has(String(key))) {
            applicable.set(String(key), outcome);
        } else {
            foreignKeys.push(String(key));
        }
    }
    if (foreignKeys.length > 0) {
        console.warn(
            `[ImportDownload] Ignoring ${foreignKeys.length} prepared quality decision(s) for files this operation did not organize`
            + ` (stale download workspace content): ${foreignKeys.join(", ")}`,
        );
    }

    // Every remaining decision must resolve to exactly one TrackFiles row.
    const missingRows = [...applicable.keys()].filter((key) => importedTrackFileIds[key] == null);
    if (missingRows.length > 0) {
        throw new Error(
            `[ImportDownload] No imported TrackFiles row reported for ${missingRows.length} track(s) with prepared quality: ${missingRows.join(", ")}`,
        );
    }

    const distinctRowIds = new Set(
        [...applicable.keys()].map((key) => importedTrackFileIds[key]),
    );
    if (distinctRowIds.size !== applicable.size) {
        throw new Error(
            `[ImportDownload] ${applicable.size} prepared quality decision(s) map onto only ${distinctRowIds.size} distinct TrackFiles row(s); refusing to guess`,
        );
    }

    // Provider identity is still checked on the row itself: the reported id must
    // belong to this provider's track file, not merely exist.
    const loadRow = db.prepare(`
        SELECT id, provider, provider_entity_type, file_type, library_id
        FROM TrackFiles
        WHERE id = ?
    `);
    const update = db.prepare(`
        UPDATE TrackFiles
        SET
          library_id = @libraryId,
          file_class = 'audio',
          source_quality = @sourceQuality,
          imported_quality = @importedQuality,
          replaygain_track_gain = COALESCE(@trackGain, replaygain_track_gain),
          replaygain_track_peak = COALESCE(@trackPeak, replaygain_track_peak),
          replaygain_album_gain = COALESCE(@albumGain, replaygain_album_gain),
          replaygain_album_peak = COALESCE(@albumPeak, replaygain_album_peak)
        WHERE id = @fileId
    `);

    db.transaction(() => {
        for (const [providerTrackId, outcome] of applicable) {
            const fileId = importedTrackFileIds[providerTrackId];
            const row = loadRow.get(fileId) as {
                id: number;
                provider: string | null;
                provider_entity_type: string | null;
                file_type: string | null;
                library_id: number | null;
            } | undefined;
            if (!row) {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} for track ${providerTrackId} does not exist`,
                );
            }
            if (row.file_type !== "track") {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} for track ${providerTrackId} is a ${row.file_type ?? "null"} file, not a track`,
                );
            }
            // Quality is applied by the organizer's TrackFiles.id. A composite
            // or mid-album fallback stamps the *supplying* provider on the file
            // while the command still names the album's provider. That mismatch
            // is not an identity error — provenance rewrites the stamp from the
            // offer next. Failing here left correctly-filed files with a failed
            // command (`tidal` vs `apple-music` on Aerosmith spatial).
            if (provider && row.provider && row.provider !== provider) {
                console.warn(
                    `[ImportDownload] TrackFiles row ${fileId} is stamped ${row.provider} while the command provider is ${provider}; applying quality by row id`,
                );
            }
            if (row.library_id != null && row.library_id !== libraryId) {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} already belongs to library ${row.library_id}, not ${libraryId}`,
                );
            }
            update.run({
                libraryId,
                sourceQuality: outcome.sourceQuality,
                importedQuality: outcome.importedQuality,
                trackGain: outcome.replayGain?.trackGain ?? null,
                trackPeak: outcome.replayGain?.trackPeak ?? null,
                albumGain: outcome.replayGain?.albumGain ?? null,
                albumPeak: outcome.replayGain?.albumPeak ?? null,
                fileId,
            });
        }
    })();
}

/**
 * Persist the provider resource and source variant selected before download on
 * the exact TrackFiles rows reported by the organizer.
 *
 * No provider-id lookup is used to find a file row. The external id is only a
 * consistency check between the operation result and the exact internal
 * ProviderItems row carried by the acquisition command.
 */
/**
 * One provider item on two editions of the same recording is one provenance.
 * Contexts that name different recordings stay ambiguous.
 * The edition being imported picks which of the same-recording contexts is stamped.
 */
export function selectProvenanceOffer(
    providerTrackId: string,
    candidates: readonly DownloadTrackOffer[],
    releaseMbid?: string | null,
): DownloadTrackOffer {
    if (candidates.length === 1) return candidates[0];
    const recordingIds = candidates.map((offer) => String(offer.canonicalRecordingMbid || "").trim());
    const sameRecording = recordingIds.every((id) => id.length > 0) && new Set(recordingIds).size === 1;
    const refuse = (): never => {
        throw new Error(
            `[ImportDownload] Downloaded track ${providerTrackId} has ${candidates.length} exact offer contexts; refusing ambiguous provenance`,
        );
    };
    if (!sameRecording) refuse();

    const release = String(releaseMbid || "").trim();
    if (release) {
        const onRelease = new Set((db.prepare(`
            SELECT track.mbid AS mbid
            FROM Tracks track
            JOIN AlbumEditions edition ON edition.id = track.album_edition_id
            WHERE edition.mbid = ?
        `).all(release) as Array<{ mbid: string | null }>)
            .map((row) => String(row.mbid || ""))
            .filter(Boolean));
        const planned = candidates.filter((offer) =>
            offer.canonicalTrackMbid && onRelease.has(offer.canonicalTrackMbid));
        if (planned.length === 1) return planned[0];
        if (planned.length > 1 && new Set(planned.map((offer) => offer.providerTrackItemId)).size === 1) {
            return planned[0];
        }
    }
    if (new Set(candidates.map((offer) => offer.providerTrackItemId)).size === 1) return candidates[0];
    return refuse();
}

export function reconstructPlanTrackOffers(
    planId: number,
    expectedProvider?: string | null,
    expectedReleaseMbid?: string | null,
): DownloadTrackOffer[] | null {
    const evaluation = evaluateAcquisitionDownload(db, planId, { allowUnverifiedProjection: true });
    if (evaluation.status !== "ready") return null;

    const command = evaluation.command;
    if (expectedProvider && command.body.provider && command.body.provider !== expectedProvider) {
        return null;
    }
    if (expectedReleaseMbid && command.body.releaseMbid && command.body.releaseMbid !== expectedReleaseMbid) {
        return null;
    }

    const offers = command.body.trackOffers;
    if (!Array.isArray(offers) || offers.length === 0) return null;
    return offers;
}

export function persistDownloadedProviderProvenance(
    libraryId: number | null | undefined,
    organizeResult: OrganizeResult,
    trackOffers: readonly DownloadTrackOffer[],
    acquisitionPlanId?: number | null,
    releaseMbid?: string | null,
): void {
    let effectiveOffers = trackOffers;
    if (effectiveOffers.length === 0 && acquisitionPlanId != null) {
        const reconstructed = reconstructPlanTrackOffers(acquisitionPlanId, undefined, releaseMbid);
        if (reconstructed && reconstructed.length > 0) {
            effectiveOffers = reconstructed;
        }
    }

    if (effectiveOffers.length === 0) {
        if (acquisitionPlanId != null && organizeResult.processedTrackIds.length > 0) {
            throw new Error(
                `[ImportDownload] Acquisition plan ${acquisitionPlanId} imported tracks without exact provider offer identity`,
            );
        }
        return;
    }

    const loadFile = db.prepare(`
        SELECT id, provider, provider_entity_type, provider_id, file_type, library_id
        FROM TrackFiles
        WHERE id = ?
    `);
    const loadProviderItem = db.prepare(`
        SELECT id, provider, entity_type, provider_id
        FROM ProviderItems
        WHERE id = ?
    `);
    const loadVariant = db.prepare(`
        SELECT id, provider_item_id
        FROM ProviderItemAudioVariants
        WHERE id = ?
    `);
    const hasSourceOccurrence = db.prepare(`
        SELECT 1 FROM ProviderEditionMembers
        WHERE provider_edition_item_id = ? AND member_item_id = ?
        LIMIT 1
    `);
    const update = db.prepare(`
        UPDATE TrackFiles
        SET
          library_id = COALESCE(@libraryId, library_id),
          provider_item_id = @providerItemId,
          source_audio_variant_id = @sourceAudioVariantId,
          provider = @provider,
          provider_entity_type = 'track',
          provider_id = @providerExternalId
        WHERE id = @fileId
    `);

    db.transaction(() => {
        for (const providerTrackId of organizeResult.processedTrackIds) {
            const fileId = organizeResult.importedTrackFileIds[String(providerTrackId)];
            if (fileId == null) {
                throw new Error(
                    `[ImportDownload] No imported TrackFiles row reported for downloaded track ${providerTrackId}`,
                );
            }
            const file = loadFile.get(fileId) as {
                id: number;
                provider: string | null;
                provider_entity_type: string | null;
                provider_id: string | null;
                file_type: string;
                library_id: number | null;
            } | undefined;
            if (!file || file.file_type !== "track") {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} for ${providerTrackId} is not an audio track`,
                );
            }
            if (libraryId != null && file.library_id != null && file.library_id !== libraryId) {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} belongs to library ${file.library_id}, not ${libraryId}`,
                );
            }

            /**
             * The offer is the authority on where a track came from; the file's
             * stamped provider is only a tie-breaker.
             *
             * A composite plan draws its tracks from several provider releases,
             * so a download queued against an Apple Music album can legitimately
             * carry a TIDAL-sourced track. The organizer stamps such a file with
             * the *command's* provider, and using that to filter offers then
             * excluded the one real candidate and failed an import whose files
             * were already correctly placed. Provider narrows a genuine
             * ambiguity; it never removes the only answer.
             */
            const byTrackId = effectiveOffers.filter((offer) =>
                String(offer.providerTrackId) === String(providerTrackId));
            const narrowed = byTrackId.length > 1 && file.provider
                ? byTrackId.filter((offer) => offer.provider === file.provider)
                : byTrackId;
            const candidates = narrowed.length > 0 ? narrowed : byTrackId;
            if (candidates.length === 0) {
                throw new Error(
                    `[ImportDownload] Downloaded track ${providerTrackId} has 0 exact offer contexts; refusing ambiguous provenance`,
                );
            }
            const offer = selectProvenanceOffer(String(providerTrackId), candidates, releaseMbid);
            if (!Number.isInteger(offer.providerTrackItemId) || Number(offer.providerTrackItemId) <= 0) {
                throw new Error(
                    `[ImportDownload] Downloaded track ${providerTrackId} has no exact provider_item_id`,
                );
            }
            const providerItem = loadProviderItem.get(offer.providerTrackItemId) as {
                id: number;
                provider: string;
                entity_type: string;
                provider_id: string;
            } | undefined;
            if (
                !providerItem
                || providerItem.entity_type !== "track"
                || providerItem.provider !== offer.provider
                || String(providerItem.provider_id) !== String(offer.providerTrackId)
            ) {
                throw new Error(
                    `[ImportDownload] Provider item ${offer.providerTrackItemId} does not identify ${offer.provider}:track:${offer.providerTrackId}`,
                );
            }
            // The file's stamped provider is the command's, which for a
            // composite plan is not necessarily the track's. Once the offer is
            // unambiguous it is the authority, and the update below rewrites
            // the stamp to match. Only a *contested* track id could redirect
            // provenance, and the narrowing above already settles that.
            if (file.provider && file.provider !== providerItem.provider && byTrackId.length > 1) {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} belongs to provider ${file.provider}, not ${providerItem.provider}`,
                );
            }
            if (file.provider_entity_type && file.provider_entity_type !== "track") {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} has provider entity type ${file.provider_entity_type}, not track`,
                );
            }
            // Same reasoning: the id the organizer stamped can be the album's.
            if (file.provider_id
                && String(file.provider_id) !== String(providerItem.provider_id)
                && byTrackId.length > 1) {
                throw new Error(
                    `[ImportDownload] Reported TrackFiles row ${fileId} identifies provider track ${file.provider_id}, not ${providerItem.provider_id}`,
                );
            }

            let sourceAudioVariantId: number | null = null;
            if (offer.providerAudioVariantId != null) {
                const variant = loadVariant.get(offer.providerAudioVariantId) as {
                    id: number;
                    provider_item_id: number;
                } | undefined;
                let belongsToSource = variant?.provider_item_id === providerItem.id;
                if (variant && !belongsToSource && offer.providerEditionItemId === variant.provider_item_id) {
                    const parent = loadProviderItem.get(variant.provider_item_id) as {
                        id:number;provider:string;entity_type:string;provider_id:string;
                    } | undefined;
                    belongsToSource = parent?.provider === providerItem.provider && parent.entity_type === 'release'
                        && parent.provider_id === offer.providerAlbumId
                        && hasSourceOccurrence.get(parent.id,providerItem.id) != null;
                }
                if (!variant || !belongsToSource) {
                    throw new Error(
                        `[ImportDownload] Audio variant ${offer.providerAudioVariantId} does not belong to provider item ${providerItem.id} or its exact source edition`,
                    );
                }
                sourceAudioVariantId = variant.id;
                if (variant.provider_item_id === providerItem.id) {
                    recordDeliveredQuality(fileId, variant.id);
                }
            }

            update.run({
                fileId,
                libraryId: libraryId ?? null,
                providerItemId: providerItem.id,
                sourceAudioVariantId,
                provider: providerItem.provider,
                providerExternalId: providerItem.provider_id,
            });
        }
    })();
}

function recoverExistingLibraryImport(
    type: string,
    providerId: string,
    provider: string,
    libraryId?: number | null,
): OrganizeResult | null {
    const recovered = getExistingLibraryFiles(type as any, providerId, provider, libraryId);
    if (recovered.length === 0) {
        return null;
    }

    // Recovery reports the SAME exact operation identity a fresh organize would,
    // so downstream per-file writes never fall back to id-shaped guessing.
    const importedTrackFileIds: Record<string, number> = {};
    for (const entry of recovered) {
        importedTrackFileIds[entry.mediaId] = entry.trackFileId;
    }

    const expectedTracks = resolveExpectedRecoveredTracks(type, providerId, recovered.length, provider);
    return {
        type,
        providerId,
        processedTrackIds: recovered.map((entry) => entry.mediaId),
        totalTracksInStaging: recovered.length,
        expectedTracks,
        importedTrackFileIds,
    } as OrganizeResult;
}

function providerImportEntityType(type: string): "release" | "track" | "video" {
    return type === "album" ? "release" : type === "video" ? "video" : "track";
}

/**
 * Resolve the canonical identity a provider download maps to, entirely through
 * the typed match authority (ProviderEditionMatches / ProviderEditionMembers →
 * ProviderTrackMatches / ProviderVideoMatches → canonical rows). ProviderItems
 * no longer stores canonical MBIDs or scalar quality, so nothing here reads a
 * provider-shadow column; quality is best-effort from the normalized audio
 * variant boundary. Values feed diagnostic import-history events only.
 */
function resolveImportHistoryContext(
    type: string,
    providerId: string,
    provider: string,
): ImportHistoryContext {
    const entityType = providerImportEntityType(type);
    const rows = db.prepare(`
        SELECT
            COALESCE(managed_artist.id, artist.mbid) AS artist_id,
            COALESCE(direct_group.mbid, track_group.mbid) AS album_id,
            COALESCE(track_recording.mbid, video_recording.mbid) AS media_id,
            (
                SELECT COALESCE(variant.provider_quality_label, variant.quality_class)
                FROM ProviderItemAudioVariants variant
                WHERE variant.provider_item_id = pi.id
                  AND variant.availability = 'available'
                ORDER BY
                  CASE variant.quality_class
                    WHEN 'spatial' THEN 0
                    WHEN 'hires-lossless' THEN 1
                    WHEN 'lossless' THEN 2
                    ELSE 3
                  END,
                  variant.id
                LIMIT 1
            ) AS quality
        FROM ProviderItems pi
        LEFT JOIN ProviderEditionMatches release_match
          ON pi.entity_type = 'release'
         AND release_match.provider_edition_item_id = pi.id
         AND release_match.match_state = 'accepted'
        LEFT JOIN AlbumEditions direct_release ON direct_release.id = release_match.edition_id
        LEFT JOIN Albums direct_group ON direct_group.id = direct_release.release_group_id
        LEFT JOIN ProviderTrackMatches track_match
          ON pi.entity_type = 'track'
         AND track_match.provider_track_item_id = pi.id
         AND track_match.match_state = 'accepted'
        LEFT JOIN Tracks track ON track.id = track_match.track_id
        LEFT JOIN Recordings track_recording ON track_recording.id = track_match.recording_id
        LEFT JOIN AlbumEditions track_release ON track_release.id = track.album_edition_id
        LEFT JOIN Albums track_group ON track_group.id = track_release.release_group_id
        LEFT JOIN ProviderVideoMatches video_match
          ON pi.entity_type = 'video'
         AND video_match.provider_video_item_id = pi.id
         AND video_match.match_state = 'accepted'
        LEFT JOIN Recordings video_recording ON video_recording.id = video_match.recording_id
        LEFT JOIN ArtistMetadata artist
          ON artist.id = COALESCE(
            direct_group.artist_metadata_id,
            track_group.artist_metadata_id,
            track_recording.artist_metadata_id,
            video_recording.artist_metadata_id
          )
        LEFT JOIN ArtistMetadata managed_artist ON managed_artist.mbid = artist.mbid
        WHERE pi.provider_id = ?
          AND pi.entity_type = ?
          AND pi.provider = ?
    `).all(
        providerId,
        entityType,
        provider,
    ) as ImportHistoryContextRow[];

    const agreedValue = (values: Array<string | null | undefined>): string | null => {
        const distinct = new Set(
            values
                .map((value) => value == null ? "" : String(value).trim())
                .filter(Boolean),
        );
        return distinct.size === 1 ? [...distinct][0] : null;
    };

    return {
        artistId: agreedValue(rows.map((row) => row.artist_id)),
        albumId: agreedValue(rows.map((row) => row.album_id)),
        mediaId: type === "album" ? null : agreedValue(rows.map((row) => row.media_id)),
        quality: agreedValue(rows.map((row) => row.quality)),
    };
}

function resolveAffectedArtistId(type: string, providerId: string, provider: string): string | null {
    return resolveImportHistoryContext(type, providerId, provider).artistId;
}

function resolveExpectedRecoveredTracks(
    type: string,
    providerId: string,
    fallbackCount: number,
    provider: string,
): number {
    if (type !== "album") {
        return Math.max(1, fallbackCount);
    }

    const normalizedProviderId = String(providerId || "").trim();
    if (!normalizedProviderId) {
        return fallbackCount;
    }

    const row = db.prepare(`
        SELECT COUNT(DISTINCT member.member_item_id) AS count
        FROM ProviderItems provider_release
        JOIN ProviderEditionMembers member
          ON member.provider_edition_item_id = provider_release.id
        JOIN ProviderItems provider_track
          ON provider_track.id = member.member_item_id
         AND provider_track.provider = provider_release.provider
         AND provider_track.entity_type = 'track'
        WHERE provider_release.provider_id = ?
          AND provider_release.entity_type = 'release'
          AND provider_release.provider = ?
    `).get(
        normalizedProviderId,
        provider,
    ) as { count?: number } | undefined;

    return Number(row?.count || fallbackCount);
}

/** The job's own canonical context, when the acquisition plan supplied one. */
type ImportReconcileContext = {
    releaseGroupMbid?: string | null;
    releaseMbid?: string | null;
    libraryId?: number | null;
};

/**
 * The release group this job belongs to, from the job's OWN canonical context.
 *
 * The plan already decided which release group it was acquiring, so prefer that
 * over re-deriving it from provider matches. `releaseMbid` is resolved to its
 * group; a release MBID that is not in the catalogue yields null rather than a
 * guess.
 */
export function releaseGroupMbidFromJobContext(context: ImportReconcileContext): string | null {
    const explicitGroup = String(context.releaseGroupMbid || "").trim();
    if (explicitGroup) {
        return explicitGroup;
    }
    const explicitRelease = String(context.releaseMbid || "").trim();
    if (!explicitRelease) {
        return null;
    }
    const row = db.prepare(`
        SELECT release_group.mbid AS release_group_mbid
        FROM AlbumEditions release
        JOIN Albums release_group ON release_group.id = release.release_group_id
        WHERE release.mbid = ?
        LIMIT 1
    `).get(explicitRelease) as { release_group_mbid?: string | null } | undefined;
    return row?.release_group_mbid ?? null;
}

/**
 * The release group implied by a provider RELEASE's accepted matches, returned
 * only when every one of them agrees.
 *
 * One provider release can be accepted against several canonical releases (an
 * edition superset), and `ORDER BY confidence LIMIT 1` would silently pick a
 * winner — reconciling download state onto the wrong album. Disagreement yields
 * null so the caller falls back to something it can justify.
 */
function agreedReleaseGroupMbidForProviderRelease(
    providerId: string,
    provider: string | null,
): string | null {
    const row = db.prepare(`
        SELECT CASE
            WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(release_group.mbid)
        END AS release_group_mbid
        FROM ProviderItems provider_release
        JOIN ProviderEditionMatches release_match
          ON release_match.provider_edition_item_id = provider_release.id
         AND release_match.match_state = 'accepted'
        JOIN AlbumEditions release
          ON release.id = release_match.edition_id
        JOIN Albums release_group
          ON release_group.id = release.release_group_id
        WHERE provider_release.entity_type = 'release'
          AND provider_release.provider_id = CAST(? AS TEXT)
          AND (? IS NULL OR provider_release.provider = ?)
    `).get(providerId, provider, provider) as { release_group_mbid?: string | null } | undefined;
    return row?.release_group_mbid ?? null;
}

/** Same agree-or-null rule for a provider TRACK, via its typed track edges. */
function agreedReleaseGroupMbidForProviderTrack(
    providerId: string,
    provider: string | null,
): string | null {
    const row = db.prepare(`
        SELECT CASE
            WHEN COUNT(DISTINCT release_group.mbid) = 1 THEN MAX(release_group.mbid)
        END AS release_group_mbid
        FROM ProviderItems provider_track
        JOIN ProviderEditionMembers member
          ON member.member_item_id = provider_track.id
        JOIN ProviderTrackMatches track_match
          ON track_match.provider_edition_member_id = member.id
         AND track_match.match_state = 'accepted'
        JOIN Tracks track ON track.id = track_match.track_id
        JOIN AlbumEditions release ON release.id = track.album_edition_id
        JOIN Albums release_group ON release_group.id = release.release_group_id
        WHERE provider_track.provider_id = CAST(? AS TEXT)
          AND provider_track.entity_type = 'track'
          AND (? IS NULL OR provider_track.provider = ?)
    `).get(providerId, provider, provider) as { release_group_mbid?: string | null } | undefined;
    return row?.release_group_mbid ?? null;
}

export function reconcileImportedDownload(
    type: string,
    providerId: string,
    organizeResult: OrganizeResult,
    provider?: string | null,
    context: ImportReconcileContext = {},
) {
    const normalizedProvider = provider || null;

    if (type === "album") {
        const processedIds = organizeResult.processedTrackIds;
        if (processedIds.length === 0) {
            throw new Error(`No tracks were successfully organized for album ${providerId}`);
        }

        const expected = organizeResult.expectedTracks || 0;
        if (processedIds.length < expected) {
            console.warn(`[ImportDownload] Album ${providerId}: only ${processedIds.length}/${expected} tracks were imported. Partial download.`);
        }

        const releaseGroupMbid = releaseGroupMbidFromJobContext(context)
            ?? agreedReleaseGroupMbidForProviderRelease(providerId, normalizedProvider);
        if (releaseGroupMbid) {
            updateAlbumDownloadStatus(releaseGroupMbid);
        } else {
            // No canonical group we can name. Recompute from the provider resource
            // instead of invalidating whatever album happens to share this id.
            updateArtistDownloadStatusFromMedia(String(providerId), normalizedProvider);
        }
        return;
    }

    if (type === "video") {
        updateArtistDownloadStatusFromMedia(String(providerId), normalizedProvider);
        return;
    }

    const releaseGroupMbid = releaseGroupMbidFromJobContext(context)
        ?? agreedReleaseGroupMbidForProviderTrack(providerId, normalizedProvider);
    if (releaseGroupMbid) {
        updateAlbumDownloadStatus(releaseGroupMbid);
        const album = db.prepare("SELECT id FROM Albums WHERE mbid = ?").get(releaseGroupMbid) as { id: number } | undefined;
        if (album && context.libraryId != null) addArtistOfChosenAlbum(db, context.libraryId, album.id);
    } else {
        updateArtistDownloadStatusFromMedia(String(providerId), normalizedProvider);
    }
}

export class MissingImportFilesError extends Error {
    constructor(type: string, providerId: string) {
        super(`Import files for ${type} ${providerId} are no longer available. Re-download the item to retry import.`);
        this.name = "MissingImportFilesError";
    }
}

export class DownloadedTracksImportService {
    static async process(
        job: ImportDownloadJob,
        options: {
            updateState: (state: ImportDownloadState) => void;
            /** Checked only at boundaries where stopping cannot roll back or corrupt an in-flight file move. */
            isCancelled?: () => boolean;
        },
    ): Promise<void> {
    const { type, providerId, resolved, originalJobId, path: payloadPath } = job.payload;
    const provider = String(job.payload.provider || "").trim();

    if (!type || !provider || !providerId) {
        throw new Error("ImportDownload job is missing the provider, type, or provider ID required to finish import.");
    }

    if (type !== "album" && type !== "track" && type !== "video") {
        throw new Error(`ImportDownload job has unsupported media type: ${type}`);
    }

    if (type === "video" && !Config.getFilteringConfig().include_videos) {
        console.log(`[ImportDownload] Skipping video import ${providerId} because music video monitoring (include_videos) is disabled in settings.`);
        const downloadPath = payloadPath
            ? validateDownloadWorkspacePath(payloadPath)
            : getDownloadWorkspacePath(type, providerId, provider || undefined);
        if (downloadPath && fs.existsSync(downloadPath)) {
            try { fs.rmSync(downloadPath, { recursive: true, force: true }); } catch { /* best-effort */ }
        }
        options.updateState({
            progress: 100,
            description: "Video import skipped (music videos disabled in settings)",
            state: "completed",
            outcome: "ok",
        });
        return;
    }

    const downloadPath = payloadPath
        ? validateDownloadWorkspacePath(payloadPath)
        : getDownloadWorkspacePath(type, providerId, provider || undefined);
    let shouldCleanupDownloadPath = false;

    const cancellationCheckpoint = (phase: string): void => {
        if (options.isCancelled?.()) {
            throw new ImportDownloadCancelledError(phase);
        }
    };

    options.updateState({
        progress: 5,
        description: "ImportDownload: preparing import",
        statusMessage: "Preparing import",
        state: "importing",
    });

    try {
        cancellationCheckpoint("preparing import");
        let organizeResult: OrganizeResult;
        let preparedImportQuality = new Map<string, PreparedImportQuality>();
        const workspaceExists = fs.existsSync(downloadPath);
        if (workspaceExists) {
            // A restart during tagging leaves a half-written copy, which would
            // otherwise be imported as one of the tracks.
            const interrupted = removeInterruptedRewrites(downloadPath);
            if (interrupted > 0) console.warn(`[ImportDownload] Removed ${interrupted} unfinished tag file(s) from ${downloadPath}`);
        }
        const workspaceHasMedia = workspaceExists && listWorkspaceFiles(downloadPath, MEDIA_EXTENSIONS).length > 0;
        if (!workspaceHasMedia) {
            const recovered = recoverExistingLibraryImport(type, providerId, provider, job.payload.libraryId);
            if (!recovered) {
                throw new MissingImportFilesError(type, providerId);
            }

            organizeResult = recovered;
            organizeResult.expectedTracks = expectedImportedTrackCount(job.payload, organizeResult.expectedTracks);

            options.updateState({
                progress: 70,
                description: "ImportDownload: recovering existing library files",
                currentFileNum: recovered.processedTrackIds.length,
                totalFiles: recovered.expectedTracks,
                statusMessage: "Recovering import from existing library files",
                state: "importing",
            });
            console.warn(`[ImportDownload] Download workspace missing or empty for ${type} ${providerId}, but imported library file(s) already exist. Recovering import job.`);
        } else {
            cancellationCheckpoint("before organizing downloaded files");
            if (type !== "video" && job.payload.acquisitionPlanId != null) {
                const hasOffers = Array.isArray(job.payload.trackOffers) && job.payload.trackOffers.length > 0;
                if (!hasOffers) {
                    const reconstructed = reconstructPlanTrackOffers(
                        job.payload.acquisitionPlanId,
                        job.payload.provider,
                        job.payload.releaseMbid,
                    );
                    if (reconstructed && reconstructed.length > 0) {
                        job.payload.trackOffers = reconstructed;
                    } else {
                        throw new Error(
                            `[ImportDownload] Acquisition plan ${job.payload.acquisitionPlanId} has no exact provider offers available for ${job.payload.provider || "import"}; refusing to organize files without identity`,
                        );
                    }
                }
            }
            await markImportLibraryMutationStarted(job.id);
            if (type === "video") {
                options.updateState({
                    progress: 10,
                    description: "ImportDownload: verifying video file",
                    statusMessage: "Verifying video file",
                    state: "importing",
                });
                await verifyVideoWorkspace(downloadPath, options.isCancelled);
            } else if (job.payload.libraryId != null) {
                options.updateState({
                    progress: 10,
                    description: "ImportDownload: applying quality profile",
                    statusMessage: "Applying library quality profile",
                    state: "importing",
                });
                preparedImportQuality = await prepareWorkspaceForLibraryProfile(
                    downloadPath,
                    job.payload.libraryId,
                    options.isCancelled,
                    (index, total) => {
                        options.updateState({
                            progress: 12,
                            description: "ImportDownload: applying quality profile",
                            statusMessage: `Checking audio quality ${index}/${total}`,
                            currentFileNum: index,
                            totalFiles: total,
                            state: "importing",
                            subphaseTick: true,
                        });
                    },
                );
            }
            options.updateState({
                progress: 15,
                description: "ImportDownload: importing downloaded files",
                statusMessage: "Importing downloaded files",
                state: "importing",
            });
            const repackedFlacTrackKeys = new Set<string>(
                [...preparedImportQuality.entries()]
                    .filter(([, outcome]) => outcome.repackedToFlac)
                    .map(([key]) => key),
            );
            organizeResult = await OrganizerService.organizeDownload({
                type,
                libraryId: job.payload.libraryId ?? null,
                providerId,
                provider: job.payload.provider || null,
                releaseGroupMbid: job.payload.releaseGroupMbid || null,
                releaseMbid: job.payload.releaseMbid || null,
                canonicalTrackMbid: job.payload.canonicalTrackMbid || null,
                canonicalRecordingMbid: job.payload.canonicalRecordingMbid || null,
                albumId: job.payload.albumId || null,
                albumTitle: job.payload.albumTitle || job.payload.album_title || null,
                slot: job.payload.slot || null,
                trackNumber: job.payload.trackNumber ?? null,
                volumeNumber: job.payload.volumeNumber ?? null,
                trackOffers: Array.isArray(job.payload.trackOffers) ? job.payload.trackOffers : undefined,
                downloadPath,
                repackedFlacTrackKeys: repackedFlacTrackKeys.size > 0 ? repackedFlacTrackKeys : undefined,
                onProgress: (progress) => {
                    // Organizer progress is emitted before each album track move
                    // and after a completed track. Those are safe boundaries:
                    // already-organized library files stay in place, while the
                    // untouched remainder can be removed with the staging root.
                    cancellationCheckpoint(`organizing downloaded files (${progress.phase})`);
                    const normalizedProgress = progress.phase === "finalizing"
                        ? 72
                        : progress.totalFiles && progress.currentFileNum !== undefined
                            ? Math.max(15, Math.min(70, 15 + Math.round((progress.currentFileNum / Math.max(progress.totalFiles, 1)) * 55)))
                            : 35;

                    options.updateState({
                        progress: normalizedProgress,
                        description: `ImportDownload: ${progress.statusMessage || "Importing downloaded files"}`,
                        currentFileNum: progress.currentFileNum,
                        totalFiles: progress.totalFiles,
                        currentTrack: progress.currentTrack,
                        currentTrackNum: progress.currentTrackNum,
                        currentVolumeNum: progress.currentVolumeNum,
                        currentProviderTrackId: progress.currentProviderTrackId,
                        trackProgress: progress.totalFiles === 1 && progress.currentFileNum === 1 ? 100 : undefined,
                        trackStatus: progress.trackStatus ?? (progress.phase === "finalizing" ? "completed" : progress.currentTrack ? "downloading" : undefined),
                        statusMessage: progress.statusMessage,
                        state: "importing",
                    });
                },
            });
        }

        organizeResult.expectedTracks = expectedImportedTrackCount(job.payload, organizeResult.expectedTracks);
        // Retries can leave several formats of one provider track in staging.
        // Count track identities, not the number of files organized for them.
        organizeResult.processedTrackIds = [...new Set(organizeResult.processedTrackIds)];
        cancellationCheckpoint("after organizing downloaded files");
        if (type !== "video") {
            await withSqliteWriteGate(() => persistDownloadedProviderProvenance(
                job.payload.libraryId,
                organizeResult,
                Array.isArray(job.payload.trackOffers) ? job.payload.trackOffers : [],
                job.payload.acquisitionPlanId,
                job.payload.releaseMbid,
            ), "import:provenance");
        }
        const importLibraryId = job.payload.libraryId;
        if (importLibraryId != null && preparedImportQuality.size > 0) {
            await withSqliteWriteGate(() => persistPreparedImportQuality(
                importLibraryId,
                preparedImportQuality,
                organizeResult,
                provider,
            ), "import:quality");
        }

        options.updateState({
            progress: 78,
            description: "ImportDownload: reconciling library state",
            currentFileNum: organizeResult.processedTrackIds.length,
            totalFiles: organizeResult.expectedTracks || organizeResult.totalTracksInStaging,
            statusMessage: "Reconciling imported library state",
            state: "importing",
        });

        await withSqliteWriteGate(() => reconcileImportedDownload(type, providerId, organizeResult, provider, {
            releaseGroupMbid: job.payload.releaseGroupMbid || null,
            releaseMbid: job.payload.releaseMbid || null,
            libraryId: job.payload.libraryId ?? null,
        }), "import:reconcile");
        cancellationCheckpoint("after reconciling library state");

        const affectedArtistId = resolveAffectedArtistId(type, providerId, provider);
        if (affectedArtistId) {
            cancellationCheckpoint("before refreshing artist statistics");
            options.updateState({
                progress: 82,
                description: "ImportDownload: verifying library file records",
                currentFileNum: organizeResult.processedTrackIds.length,
                totalFiles: organizeResult.expectedTracks || organizeResult.totalTracksInStaging,
                statusMessage: "Verifying library file records",
                state: "importing",
            });

            // The organizer already creates track_files records for every file
            // it processes (tracks, videos, covers, lyrics, etc.) via upsertLibraryFile().
            // A full DiskScanService.scan() here is unnecessary — it would re-walk the
            // entire artist directory and re-parse every unmapped audio file (1-5s per FLAC).
            await ArtistStatisticsService.refreshAsync([affectedArtistId]);
            cancellationCheckpoint("after refreshing artist statistics");
        }

        if ((type === "album" || type === "track") && organizeResult.processedTrackIds.length > 0) {
            // Network enrichment (provider tag supplements, lyrics, animated
            // cover) runs after this import as EnrichImportedFiles, and catalog
            // identity after the plan is released (resolveImportedCatalogIdentity).
            // Neither holds the import slot. Identity here also always failed
            // with AcquisitionPlanInUseError, because this import owns that plan.
            const importedFileIds = importedLibraryFileIds(organizeResult);
            if (importedFileIds.length === 0) {
                throw new Error(
                    `[ImportDownload] Organizer reported ${organizeResult.processedTrackIds.length} processed audio item(s) without exact TrackFiles row identity`,
                );
            }
            await rememberImportTouchedFiles(job.id, importedFileIds);
            const reportFile = (index: number, total: number, progress: number, description: string): void => {
                options.updateState({
                    progress,
                    description,
                    statusMessage: description,
                    currentFileNum: index,
                    totalFiles: total,
                    state: "importing",
                    subphaseTick: true,
                });
            };
            const metadataConfig = Config.getMetadataConfig();
            const qualityConfig = Config.getQualityConfig();
            if (metadataConfig.save_album_cover || qualityConfig.embed_cover) {
                options.updateState({ progress: 90, description: "ImportDownload: caching artwork", statusMessage: "Caching artwork", state: "importing" });
                cancellationCheckpoint("before caching dest album artwork");
                await ensureDestAlbumArtworkForFileIds(importedFileIds, (index, total) => {
                    reportFile(index, total, 90, "ImportDownload: caching artwork");
                });
            }

            options.updateState({
                progress: 94,
                description: "ImportDownload: applying audio tag rules",
                currentFileNum: organizeResult.processedTrackIds.length,
                totalFiles: organizeResult.expectedTracks || organizeResult.totalTracksInStaging,
                statusMessage: "Applying audio tag rules",
                state: "importing",
            });

            cancellationCheckpoint("before applying audio tag rules");
            await ensureAlbumCatalogGenresForFileIds(importedFileIds);
            if (isAudioTagMaintenanceEnabled(metadataConfig, qualityConfig)) {
                const retagResult = await AudioTagService.apply(importedFileIds, {
                    onFileStart: (index, total) => reportFile(index, total, 94, "ImportDownload: applying audio tag rules"),
                });
                assertImportedAudioTagsApplied(retagResult, `${type} ${providerId}`);
            }
            cancellationCheckpoint("after applying audio tag rules");
            if (shouldQueueImportEnrichment({
                metadataConfig,
                qualityConfig,
                provider,
                type,
                albumVideoCover: organizeResult.albumVideoCover,
            })) {
                await withSqliteWriteGate(() => CommandQueueManager.enqueueOrCoalesceEnrichImportedFiles({
                    title: [resolved?.title ?? job.payload.title, resolved?.artist ?? job.payload.artist].filter(Boolean).join(" by "),
                    fileIds: importedFileIds,
                    provider,
                    albumProviderIds: type === "album" ? [providerId] : [],
                    trackProviderIds: type === "track" ? [providerId] : [],
                    albumVideoCover: organizeResult.albumVideoCover,
                }, `import-enrichment:${job.id}`), "import:enrichment");
            }
        }

        if (type === "video" && organizeResult.processedTrackIds.length > 0) {
            cancellationCheckpoint("before applying video tag rules");
            options.updateState({
                progress: 94,
                description: "ImportDownload: applying video tag rules",
                currentFileNum: organizeResult.processedTrackIds.length,
                totalFiles: organizeResult.totalTracksInStaging,
                statusMessage: "Applying video tag rules",
                state: "importing",
            });
            const videoFileIds = importedLibraryFileIds(organizeResult);
            if (videoFileIds.length === 0) throw new Error("Video importer did not report exact TrackFiles identities");
            await rememberImportTouchedFiles(job.id, videoFileIds);
            const retagResult = await VideoTagService.apply(videoFileIds, {
                onFileStart: (index, total) => options.updateState({
                    progress: 94,
                    description: "ImportDownload: applying video tag rules",
                    statusMessage: "Applying video tag rules",
                    currentFileNum: index,
                    totalFiles: total,
                    state: "importing",
                    subphaseTick: true,
                }),
            });
            if (retagResult.errors.length > 0 || retagResult.missing > 0) {
                throw new Error(`Video tagging failed for ${providerId}: ${retagResult.errors.map(item => item.error).join("; ") || "imported file is missing"}`);
            }
            cancellationCheckpoint("after applying video tag rules");
        }

        try {
            const settledFileIds = importedLibraryFileIds(organizeResult);
            if (settledFileIds.length > 0) {
                const importedRows = db.prepare(`
                    SELECT DISTINCT track_id, recording_id, album_edition_id, library_id
                    FROM TrackFiles
                    WHERE id IN ${SQL_JSON_LIST}
                `).all(jsonList(settledFileIds)) as Array<{
                    track_id: number | null;
                    recording_id: number | null;
                    album_edition_id: number | null;
                    library_id: number | null;
                }>;
                const recordingIds = [...new Set(
                    importedRows.map((row) => row.recording_id).filter((id): id is number => id != null),
                )];
                await settleImportedRecordings(recordingIds);
                const trackIds = [...new Set(
                    importedRows.map((row) => row.track_id).filter((id): id is number => id != null),
                )];
                const editionIds = [...new Set(
                    importedRows.map((row) => row.album_edition_id).filter((id): id is number => id != null),
                )];
                const clearedBugs = await withSqliteWriteGate(
                    () => clearOfferBugsForImportedMedia(db, {
                        trackIds,
                        recordingIds,
                        editionIds,
                        libraryId: job.payload.libraryId ?? null,
                    }),
                    "import:clear-offer-bugs",
                );
                if (clearedBugs > 0) {
                    console.log(`[ImportDownload] Cleared ${clearedBugs} resolved offer bug warning(s) after importing ${type} ${providerId}`);
                }
            }
        } catch (settleError) {
            console.warn("[ImportDownload] Unmonitored-file settlement failed:", settleError);
        }

        cancellationCheckpoint("before recording import history");
        const liveCommand = CommandQueueManager.get(job.id);
        const liveDownloadState = (liveCommand?.payload?.downloadState || {}) as Record<string, unknown>;
        const payloadDownloadState = (job.payload?.downloadState || {}) as Record<string, unknown>;
        const existingDownloadState = {
            ...payloadDownloadState,
            ...liveDownloadState,
        };
        const trackResults = buildImportTrackResults({
            processedTrackIds: organizeResult.processedTrackIds,
            trackGaps: organizeResult.trackGaps,
            trackOffers: Array.isArray(job.payload.trackOffers) ? job.payload.trackOffers : undefined,
            existingTracks: Array.isArray(existingDownloadState.tracks)
                ? (existingDownloadState.tracks as Array<{
                    title?: string;
                    trackNum?: number;
                    volumeNum?: number;
                    status?: string;
                    reason?: string;
                    providerTrackId?: string;
                }>)
                : undefined,
        });
        const historyContext = resolveImportHistoryContext(type, providerId, provider);
        try {
            await withSqliteWriteGate(() => recordHistoryEvent({
                artistId: historyContext.artistId,
                albumId: historyContext.albumId,
                mediaId: historyContext.mediaId,
                eventType: HISTORY_EVENT_TYPES.DownloadImported,
                quality: historyContext.quality,
                sourceTitle: String(resolved?.title || providerId),
                data: {
                    type,
                    providerId,
                    originalJobId: originalJobId ?? null,
                    processedTrackIds: {
                        count: organizeResult.processedTrackIds.length,
                        expected: organizeResult.expectedTracks ?? organizeResult.totalTracksInStaging ?? null,
                    },
                    ...(trackResults.length > 0 ? { trackResults } : {}),
                },
            }), "import:history");
        } catch (historyError) {
            console.warn(`[ImportDownload] Failed to write DownloadImported history event for ${type} ${providerId}:`, historyError);
        }

        const expectedProcessedTracks = organizeResult.expectedTracks ?? 0;
        const trackOfferCount = Array.isArray(job.payload.trackOffers) ? job.payload.trackOffers.length : 0;
        const acquisitionMode = String(job.payload.acquisitionMode || "").trim();
        const isTrackOffersJob = downloadsSelectedOffers(job.payload) && trackOfferCount > 0;
        // Soft-incomplete for normal full-album downloads (bonus files, etc.).
        // Hybrid trackOffers must not green-check when most catalog tracks never landed.
        const softIncomplete = type === "album"
            && !isTrackOffersJob
            && expectedProcessedTracks > 0
            && organizeResult.processedTrackIds.length < expectedProcessedTracks;
        const offerShortfall = offeredImportShortfall({
            type,
            acquisitionMode,
            provider,
            processedCount: organizeResult.processedTrackIds.length,
            trackOfferCount,
        });
        const offerGaps = offerShortfall
            ? mergeOrganizeTrackGaps(
                organizeResult.trackGaps,
                listUnorganizedTrackGaps(
                    Array.isArray(job.payload.trackOffers) ? job.payload.trackOffers : [],
                    organizeResult.processedTrackIds,
                ),
            )
            : (organizeResult.trackGaps || []);

        if (softIncomplete || offerShortfall) {
            try {
                await withSqliteWriteGate(() => recordHistoryEvent({
                    artistId: historyContext.artistId,
                    albumId: historyContext.albumId,
                    mediaId: historyContext.mediaId,
                    eventType: HISTORY_EVENT_TYPES.AlbumImportIncomplete,
                    quality: historyContext.quality,
                    sourceTitle: String(resolved?.title || providerId),
                    data: {
                        type,
                        providerId,
                        originalJobId: originalJobId ?? null,
                        importTrackGaps: offerGaps,
                        ...(trackResults.length > 0 ? { trackResults } : {}),
                        unorganizedTrackOffers: isTrackOffersJob
                            ? describeUnorganizedTrackOffers(job.payload.trackOffers ?? [], organizeResult.processedTrackIds)
                            : undefined,
                        totalTracksInStaging: organizeResult.totalTracksInStaging,
                        processedTrackIds: {
                            count: organizeResult.processedTrackIds.length,
                            expected: isTrackOffersJob
                                ? trackOfferCount
                                : expectedProcessedTracks,
                        },
                    },
                }), "import:history");
            } catch (historyError) {
                console.warn(`[ImportDownload] Failed to write AlbumImportIncomplete history event for ${type} ${providerId}:`, historyError);
            }
        }

        if (offerShortfall) {
            const missing = describeUnorganizedTrackOffers(
                Array.isArray(job.payload.trackOffers) ? job.payload.trackOffers : [],
                organizeResult.processedTrackIds,
            );
            console.warn(
                `[ImportDownload] Hybrid album ${providerId}: organized ${organizeResult.processedTrackIds.length}/${trackOfferCount}. `
                + `Still wanted: ${missing.join("; ") || "none identified"}`,
            );
        }

        cancellationCheckpoint("before completing import");
        const priorWarning = typeof existingDownloadState.warningMessage === "string"
            ? existingDownloadState.warningMessage.trim()
            : "";
        const gapWarning = offerGaps.length > 0
            ? `Imported ${organizeResult.processedTrackIds.length}/${isTrackOffersJob ? trackOfferCount : (expectedProcessedTracks || organizeResult.totalTracksInStaging)}. Still wanted: ${
                offerGaps.slice(0, 5).map((gap) => {
                    const position = gap.position ? `${gap.position} ` : "";
                    const title = gap.title ? `"${gap.title}" ` : "";
                    return `${position}${title}(${gap.providerId}) ${gap.cause}`;
                }).join("; ")
            }${offerGaps.length > 5 ? ` and ${offerGaps.length - 5} more` : ""}`
            : (softIncomplete
                ? `Imported ${organizeResult.processedTrackIds.length}/${expectedProcessedTracks} tracks; missing track(s) remain wanted.`
                : "");
        const warningMessage = [priorWarning, gapWarning].filter(Boolean).join(" ");
        const completedWithWarning = Boolean(warningMessage);
        options.updateState({
            progress: 100,
            description: "ImportDownload: completed",
            currentFileNum: organizeResult.processedTrackIds.length,
            totalFiles: organizeResult.expectedTracks || organizeResult.totalTracksInStaging,
            statusMessage: completedWithWarning ? warningMessage : "Import completed",
            state: "completed",
            ...(trackResults.length > 0 ? { tracks: trackResults } : {}),
            ...(completedWithWarning
                ? {
                    outcome: "completedWithWarning" as const,
                    warningMessage,
                    primaryProvider: typeof existingDownloadState.primaryProvider === "string"
                        ? existingDownloadState.primaryProvider
                        : undefined,
                    fallbackProvider: typeof existingDownloadState.fallbackProvider === "string"
                        ? existingDownloadState.fallbackProvider
                        : undefined,
                }
                : {}),
        });

        shouldCleanupDownloadPath = true;
    } catch (error) {
        if (isImportDownloadCancelledError(error)) {
            // Only the validated download workspace is disposable. Files already
            // moved into a configured library root are deliberately preserved.
            shouldCleanupDownloadPath = true;
            throw error;
        }

        const historyContext = resolveImportHistoryContext(type, providerId, provider);
        const message = error instanceof Error ? error.message : String(error);
        try {
            await withSqliteWriteGate(() => recordHistoryEvent({
                artistId: historyContext.artistId,
                albumId: historyContext.albumId,
                mediaId: historyContext.mediaId,
                eventType: HISTORY_EVENT_TYPES.DownloadFailed,
                quality: historyContext.quality,
                sourceTitle: String(resolved?.title || providerId),
                data: {
                    type,
                    providerId,
                    originalJobId: originalJobId ?? null,
                    error: message,
                },
            }), "import:history");
        } catch (historyError) {
            console.warn(`[ImportDownload] Failed to write DownloadFailed history event for ${type} ${providerId}:`, historyError);
        }

        throw error;
    } finally {
        if (shouldCleanupDownloadPath) {
            try {
                fs.rmSync(downloadPath, { recursive: true, force: true });
                removeEmptyParents(path.dirname(downloadPath), Config.getDownloadPath());
            } catch {
                // ignore cleanup errors
            }
        }
    }
    }
}


function needsTagSupplementRefresh(metadataConfig: ReturnType<typeof Config.getMetadataConfig>): boolean {
    return (metadataConfig.write_audio_tags_policy ?? "no") !== "no"
        || metadataConfig.embed_replaygain !== false;
}

export function shouldQueueImportEnrichment(options: {
    metadataConfig: ReturnType<typeof Config.getMetadataConfig>;
    qualityConfig: ReturnType<typeof Config.getQualityConfig>;
    provider: string | null | undefined;
    type: string;
    albumVideoCover?: unknown;
}): boolean {
    const wantsSupplements = Boolean(options.provider)
        && (options.type === "album" || options.type === "track")
        && needsTagSupplementRefresh(options.metadataConfig);
    const wantsLyrics = Boolean(options.metadataConfig.save_lyrics || options.qualityConfig.embed_lyrics);
    return wantsSupplements || wantsLyrics || Boolean(options.albumVideoCover);
}

/**
 * Network extras for files an import already filed: provider tag supplements,
 * lyrics and the animated album cover. Each tolerates provider failure; the
 * audio stays filed either way. Re-running converges: sidecars that exist are
 * kept and the retag writes the same tags only when new DB facts or
 * embeddable lyrics arrived.
 */
export async function enrichImportedFiles(payload: EnrichImportedFilesCommand): Promise<void> {
    const fileIds = payload.fileIds;
    const metadataConfig = Config.getMetadataConfig();
    const qualityConfig = Config.getQualityConfig();
    let supplementsChanged = 0;
    if (
        needsTagSupplementRefresh(metadataConfig)
        && payload.provider
        && (payload.albumProviderIds.length > 0 || payload.trackProviderIds.length > 0)
    ) {
        try {
            supplementsChanged = await ProviderTrackTagSupplementService.refresh({
                providerId: payload.provider,
                albumProviderIds: payload.albumProviderIds,
                trackProviderIds: payload.trackProviderIds,
            });
        } catch (error) {
            console.warn(`[ImportEnrichment] Provider tag supplements failed for ${payload.provider}; tagging without them:`, error);
        }
    }
    const videoCoverRequests = [
        ...(payload.albumVideoCover ? [payload.albumVideoCover] : []),
        ...(Array.isArray(payload.albumVideoCovers) ? payload.albumVideoCovers : []),
    ];
    const seenVideoCovers = new Set<string>();
    for (const videoCover of videoCoverRequests) {
        const key = JSON.stringify([
            String(videoCover.provider || "").trim(),
            String(videoCover.providerAlbumId || "").trim(),
            String(videoCover.albumDir || "").trim(),
        ]);
        if (seenVideoCovers.has(key)) continue;
        seenVideoCovers.add(key);
        try {
            await OrganizerService.saveAlbumVideoCover(videoCover);
        } catch (error) {
            console.warn(
                `[ImportEnrichment] Album video cover failed for ${videoCover.provider} album ${videoCover.providerAlbumId}; continuing batch:`,
                error,
            );
        }
    }
    let lyricResult: TrackLyricsMaterializeResult | null = null;
    if (metadataConfig.save_lyrics || qualityConfig.embed_lyrics) {
        try {
            lyricResult = await TrackLyricsMaterializer.materializeForFileIds(fileIds);
        } catch (error) {
            console.warn(`[ImportEnrichment] Lyrics failed for ${fileIds.length} imported file(s):`, error);
        }
    }
    const embeddableLyricFileIds = qualityConfig.embed_lyrics === true && lyricResult
        ? fileIds.filter((id) => lyricResult!.lyricsByFileId.get(id) != null)
        : [];
    if (
        isAudioTagMaintenanceEnabled(metadataConfig, qualityConfig)
        && (supplementsChanged > 0 || embeddableLyricFileIds.length > 0)
    ) {
        const retagFileIds = supplementsChanged > 0 ? fileIds : embeddableLyricFileIds;
        const retagResult = await AudioTagService.apply(retagFileIds, {
            lyricsByFileId: lyricResult?.lyricsByFileId,
        });
        assertImportedAudioTagsApplied(retagResult, `${retagFileIds.length} imported file(s)`);
    }
}

/** Catalog identity + album metadata refresh after an import completed and
 * released its acquisition plan. Never runs inside the disk-exclusive slot. */
export async function resolveImportedCatalogIdentity(type: string, providerId: string, provider: string | null): Promise<void> {
    try {
        if (type === "album") {
            await MetadataIdentityService.resolveAlbum(providerId, { provider: provider || undefined } as any);
            const { RefreshAlbumService } = await import("../music/refresh-album-service.js");
            await RefreshAlbumService.refreshMetadata(providerId, { provider: provider || undefined });
        } else if (type === "track") {
            await MetadataIdentityService.resolveTrack(providerId, { provider: provider || undefined } as any);
        }
    } catch (error) {
        console.warn(`[ImportDownload] Post-import catalog identity refresh failed for ${type} ${providerId}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

const STEREO_QUALITY_LADDER: Record<string, number> = {
    "low": 1,
    "lossy": 2,
    "high": 2,
    "lossless": 3,
    "hires-lossless": 4,
};

function stereoLadderRank(value: string | null | undefined): number | null {
    const normalized = String(value || "").trim().toLowerCase().replace(/_/g, "-");
    const key = normalized === "hires" || normalized === "hi-res-lossless" ? "hires-lossless" : normalized;
    return STEREO_QUALITY_LADDER[key] ?? null;
}

/**
 * Compare what the provider advertised for this exact track variant with what
 * the provider actually delivered (source_quality: the downloaded stream as
 * probed BEFORE any profile conversion, so our own downconvert never counts as
 * an under-delivery). When the file is below the advertisement (TIDAL
 * "HIRES_LOSSLESS" that streams as 16/44.1), record the delivered class on the
 * variant and on plan tracks that use it, so the track/album badge and future
 * plan ranking stop treating it as hi-res. provider_quality_label is left as
 * advertised. Spatial variants are not touched.
 */
export function recordDeliveredQuality(fileId: number, variantId: number): void {
    // Measured stream class, before any profile conversion. The provider's own
    // quality_class / label are never touched here: they are source capability.
    const row = db.prepare(`
        SELECT
          COALESCE(NULLIF(TRIM(file.source_quality), ''), NULLIF(TRIM(file.imported_quality), ''), NULLIF(TRIM(file.quality), '')) AS measured,
          variant.quality_class AS advertised
        FROM TrackFiles file
        JOIN ProviderItemAudioVariants variant ON variant.id = ?
        WHERE file.id = ?
    `).get(variantId, fileId) as { measured: string | null; advertised: string | null } | undefined;
    if (!row) return;
    const measuredRank = stereoLadderRank(row.measured);
    if (measuredRank == null || stereoLadderRank(row.advertised) == null) return;
    const delivered = ({ 1: "lossy", 2: "lossy", 3: "lossless", 4: "hires-lossless" } as Record<number, string>)[measuredRank];
    db.prepare(`
        UPDATE ProviderItemAudioVariants
        SET delivered_quality_class = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND delivered_quality_class IS NOT ?
    `).run(delivered, variantId, delivered);
}
