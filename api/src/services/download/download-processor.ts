import { AcquisitionPlanInUseError, isAcquisitionPlanOwnedByCommand } from "../music/acquisition-plan-ownership.js";
import { resolveImportedCatalogIdentity } from "../mediafiles/downloaded-tracks-import-service.js";
import { ProviderUnavailableError } from "./provider-unavailable-error.js";
import { RefreshAlbumService } from "../music/refresh-album-service.js";
import {
    assessOfferDownloadFailure,
    curateArtistsUsingOffer,
    storeOfferAvailability,
    clearOfferFailureStateOnSuccess,
    clearOfferFailureStreak,
    hasOfferFailureStreakOrNeedsCookies,
    type OfferFailureTarget,
} from "./offer-availability.js";
import { isMissingImportFilesError } from "./download-recovery.js";
import { providerRequestWorkerData } from "../providers/provider-request-state.js";
import { superviseDownloadProcesses } from "./download-child-process.js";
import { validateExecutionManifest } from './execution-manifest.js';
import { applyTrackProgress } from '../../contracts/track-progress.js';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { db, runGatedChunkedWrite, withSqliteWriteGate } from '../../database.js';
import { startExecutionHeartbeat } from '../commands/worker/execution-heartbeat.js';
import {CommandModel, CommandModelOf} from "../commands/command-model.js";
import { DOWNLOAD_COMMAND_NAMES, DOWNLOAD_OR_IMPORT_COMMAND_NAMES, CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { addPhaseTimings, PhaseTimer } from "../commands/phase-timer.js";
import { parseSqliteDate } from "../commands/command-ordering.js";
import {
    listImportPendingHandoffs,
    listStrandedImportHandoffs,
    type ImportPendingHandoff,
} from "../commands/import-admission.js";
import { freeSpaceShortage } from "../mediafiles/free-space.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { getConfigSection, Config } from '../config/config.js';
import { downloadEvents } from './download-events.js';
import { DownloadWaitQueue, type QueueRankRow } from './download-wait-queue.js';
import { withVerifiedAcquisitionFiles } from '../music/acquisition-file-verification.js';
import { evaluateWaitingAcquisitionPlan } from './waiting-acquisition-plan.js';
import {
    describeSqliteWriter,
    forceReleaseSqliteWriteMutexOwner,
    isSqliteWriteGateContended,
    isSqliteWriteMutexHeld,
    isSqliteWriteMutexWaiter,
    tryAcquireSqliteWriteMutex,
    releaseSqliteWriteMutex,
    SLOW_SQLITE_WRITE_WAIT_MS,
    SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY,
    sqliteWriteMutexWorkerData,
} from "../../database/sqlite-write-mutex.js";
import { downloadBackendRegistry } from './download-backend.js';
import { readIntEnv } from '../../utils/env.js';
import { resolveWorkerEntry } from '../../utils/worker-entry.js';
import { formatDisambiguatedTitle, formatTrackDisplayTitle } from '../../utils/display-title.js';
import { resolveEnabledAudioLibraryTarget } from '../music/acquisition-download-command.js';
import fs from 'fs';
import path from 'path';
import {
    getDownloadWorkspacePath,
    getDefaultStreamingSource,
    buildStreamingMediaUrl,
} from '../download/download-routing.js';
import {
    isKnownProviderVideoOffer,
    resolvePreferredVideoOffer,
} from '../music/video-offer-resolver.js';
import {
    classifyDownloadFailure,
    executeWithSameOfferRetries,
    formatFallbackSuccessMessage,
    formatProviderLabel,
    isDownloadCancellationError,
    isTimeoutError,
} from './download-failure-policy.js';
import {
    listRankedAlbumOffers,
    listRankedAlbumTrackOffers,
    listRankedTrackOffers,
    listRankedVideoOffers,
    makeOfferAttemptKey,
    nextOfferAfterTried,
    type RankedDownloadOffer,
} from './download-offer-fallback.js';
import { AlbumQueryService } from "../music/album-query-service.js";
import { streamingProviderManager } from '../providers/index.js';
import type {
    DownloadAlbumCommand,
    DownloadMediaType,
    DownloadStatePayload,
    DownloadTrackOffer,
    DownloadTrackStateEntry,
    ImportDownloadCommand,
    DownloadTrackCommand,
    DownloadVideoCommand,
    ResolvedDownloadMetadata,
} from '../commands/command-bodies.js';
import { DownloadedTracksImportService } from '../mediafiles/downloaded-tracks-import-service.js';
import { FileMutationJournal } from '../mediafiles/file-mutation-journal.js';
import { removeEmptyParents } from '../mediafiles/library-files.js';
import { appEvents, AppEvent, type CommandEventPayload } from '../commands/app-events.js';
import { asProviderAuthError, ProviderAuthError } from '../providers/provider-auth-error.js';
import { providersNeedingReauth, providerNeedsReauth, queueHoldMessage, recordProviderAuthFailure } from '../providers/provider-auth-state.js';
import { probeDeezerBeforeDownloadBatch, startDeezerAuthProbeLoop } from '../providers/deezer/deezer-arl-health.js';
import { startAppleWrapperHoldProbeLoop } from '../providers/apple-music/apple-music-auth.js';
import { startYouTubeBotCheckReleaseLoop } from '../providers/youtube-music/youtube-bot-check.js';
import { isAppleUnavailableTrackError } from '../providers/apple-music/apple-music-backend.js';
import { CommandInterruptedError, CommandWorkerPool, isPoolShutdownError, MAX_CONCURRENT_IMPORTS } from '../commands/worker/command-worker-pool.js';
import {
    getDownloadQueueControlState,
    setDownloadQueuePaused,
} from './download-queue-control.js';

import {
    ensureMetadataReady as ensureDownloadMetadataReady,
    getCanonicalAlbumDownloadProgress as getCanonicalAlbumDownloadProgressFromMetadata,
    isCanonicalProviderItemDownloaded as isCanonicalProviderItemDownloadedFromMetadata,
    resolveDownloadMetadata as resolveDownloadMetadataFromModule,
    resolveDownloadQuality as resolveDownloadQualityFromModule,
    resolvePayloadProvider as resolvePayloadProviderFromMetadata,
} from './download-metadata.js';

/**
 * Re-resolve the exact provider rows an offer names after a fallback.
 *
 * A fallback swaps which provider actually supplies a track, so every id that
 * identified the original provider's row is now wrong: the item, its edition
 * and the audio variant all belong to the provider we just failed on. Carrying
 * them made the offer describe two different tracks at once, and the import
 * refused it — "Provider item 13547 does not identify tidal:track:506688457" —
 * after the audio had already been fetched and filed.
 *
 * Anything that cannot be resolved for the new provider is cleared rather than
 * inherited. A null is an honest "not known"; a stale id is a false claim, and
 * the import checks these precisely because provenance decides what the library
 * believes it holds.
 */
export function resolveFallbackProvenance(next: {
    provider: string;
    providerId: string;
    providerAlbumId?: string | null;
}): {
    providerTrackItemId?: number;
    providerEditionItemId?: number | null;
    providerAudioVariantId?: number | null;
    acquisitionPlanSourceId?: number | null;
} {
    const trackItem = db.prepare(`
        SELECT id FROM ProviderItems
        WHERE provider = ? AND entity_type = 'track' AND provider_id = ?
    `).get(next.provider, String(next.providerId)) as { id: number } | undefined;

    const editionItem = next.providerAlbumId
        ? db.prepare(`
            SELECT id FROM ProviderItems
            WHERE provider = ? AND entity_type = 'release' AND provider_id = ?
        `).get(next.provider, String(next.providerAlbumId)) as { id: number } | undefined
        : undefined;

    // The variant the new provider can actually deliver for this track. Best
    // available rather than the tier the plan chose from the old provider,
    // which is exactly what a fallback is conceding.
    const variant = trackItem
        ? db.prepare(`
            SELECT id FROM ProviderItemAudioVariants
            WHERE provider_item_id = ?
              AND availability NOT IN (
                'unavailable', 'no_longer_available', 'geography_restricted',
                'entitlement_restricted', 'explicit_policy_ineligible', 'quality_unavailable'
              )
            ORDER BY CASE quality_class
                WHEN 'spatial' THEN 0
                WHEN 'hires-lossless' THEN 1
                WHEN 'lossless' THEN 2
                ELSE 3
              END, id
            LIMIT 1
        `).get(trackItem.id) as { id: number } | undefined
        : undefined;

    return {
        providerTrackItemId: trackItem?.id,
        providerEditionItemId: editionItem?.id ?? null,
        providerAudioVariantId: variant?.id ?? null,
        // The plan source selected the *original* provider's release; a
        // fallback is by definition off-plan.
        acquisitionPlanSourceId: null,
    };
}

/**
 * Replace every provider-native field on a per-track offer after fallback.
 * Canonical MBIDs and track positions remain attached to the requested slot,
 * but no provider album, item, variant or plan-source id may survive from the
 * provider that failed.
 */
export function applyFallbackTrackOffer(
    current: DownloadTrackOffer,
    next: RankedDownloadOffer,
): DownloadTrackOffer {
    const resolved = resolveFallbackProvenance(next);
    return {
        ...current,
        provider: next.provider,
        providerTrackId: next.providerId,
        providerAlbumId: next.providerAlbumId ?? null,
        providerTrackItemId: next.providerItemId ?? resolved.providerTrackItemId,
        providerEditionItemId: next.providerAlbumItemId ?? resolved.providerEditionItemId,
        providerAudioVariantId: next.providerAudioVariantId ?? resolved.providerAudioVariantId,
        acquisitionPlanSourceId: null,
        quality: next.quality ?? null,
    };
}

/**
 * Rebind every planned track to the exact occurrence on a fallback provider
 * edition. Returning null rejects an incomplete or ambiguous album fallback;
 * the importer must never infer provenance after files have moved.
 */
export function remapAlbumTrackOffersForFallback(
    trackOffers: readonly DownloadTrackOffer[],
    fallback: Pick<RankedDownloadOffer, "provider" | "providerId">,
    librarySlot?: string | null,
): DownloadTrackOffer[] | null {
    const remapped: DownloadTrackOffer[] = [];
    for (const current of trackOffers) {
        const candidates = listRankedAlbumTrackOffers({
            provider: fallback.provider,
            providerAlbumId: fallback.providerId,
            trackMbid: current.canonicalTrackMbid,
            recordingMbid: current.canonicalRecordingMbid,
            librarySlot,
        });
        if (candidates.length !== 1) return null;
        remapped.push(applyFallbackTrackOffer(current, candidates[0]));
    }
    const identities = new Set<string>();
    for (const offer of remapped) {
      const identity = `${offer.provider}:${offer.providerTrackId}`;
      if (identities.has(identity)) return null;
      identities.add(identity);
    }
    return remapped;
}

export function resetTracksForImportState(
    tracks?: DownloadTrackStateEntry[],
): DownloadTrackStateEntry[] | undefined {
    if (!tracks?.length) {
        return undefined;
    }

    return tracks.map((track) => ({
        ...track,
        status: track.status === 'skipped' ? 'skipped' : 'queued',
    }));
}

export function isSqliteBusyError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const code = (error as { code?: string }).code;
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT' || code === 'SQLITE_LOCKED') {
        return true;
    }
    const message = (error as { message?: string }).message;
    return typeof message === 'string' && /database( table)? is locked/i.test(message);
}

/**
 * Catalog-anchored X/Y for album jobs. Provider/tiddl queue totals must not
 * replace the MusicBrainz tracklist length (hybrids/edition mismatches).
 */
export function resolveDownloadTrackOfferIndex(tracks: DownloadTrackStateEntry[], offer: DownloadTrackOffer): number {
    let candidates = tracks.map((track, index) => ({ track, index }));
    if (offer.canonicalTrackMbid && tracks.some(track => track.canonicalTrackMbid)) {
        candidates = candidates.filter(({ track }) => track.canonicalTrackMbid === offer.canonicalTrackMbid);
    } else {
        candidates = candidates.filter(({ track }) =>
            track.providerTrackId === offer.providerTrackId
            && (offer.trackNum == null || track.trackNum === offer.trackNum)
            && (offer.volumeNum == null || track.volumeNum === offer.volumeNum));
    }
    return candidates.length === 1 ? candidates[0].index : -1;
}

export function deriveCatalogFileProgress(
    tracks: Array<{ status?: string | null }> | null | undefined,
): { totalFiles: number; currentFileNum: number; completed: number } | null {
    if (!Array.isArray(tracks) || tracks.length === 0) {
        return null;
    }
    const totalFiles = tracks.length;
    const completed = tracks.filter((track) => {
        const status = String(track?.status || "");
        return status === "completed" || status === "skipped";
    }).length;
    if (completed >= totalFiles) {
        return { totalFiles, currentFileNum: totalFiles, completed: totalFiles };
    }
    const downloadingIndex = tracks.findIndex((track) => String(track?.status || "") === "downloading");
    if (downloadingIndex >= 0) {
        return { totalFiles, currentFileNum: downloadingIndex + 1, completed };
    }
    // Next queued/error row, else stay on completed count.
    const nextIndex = tracks.findIndex((track) => {
        const status = String(track?.status || "");
        return status === "queued" || status === "error" || !status;
    });
    if (nextIndex >= 0) {
        return { totalFiles, currentFileNum: nextIndex + 1, completed };
    }
    return { totalFiles, currentFileNum: Math.min(totalFiles, completed), completed };
}

export type ProviderAlbumFallbackTrackRow = {
    provider_id: string;
    title: string | null;
    canonical_disambiguation: string | null;
    version: string | null;
    track_number: number | null;
    volume_number: number | null;
};

/**
 * Last-resort tracklist for an album job whose canonical tracklist is unknown:
 * the provider release's own member tracks.
 *
 * Album membership is a ProviderEditionMembers occurrence, and a member's
 * canonical track comes from the accepted ProviderTrackMatches edge on that
 * occurrence — never from MBID shadow columns on the item, which no longer
 * exist. The release is resolved by the full provider identity (provider +
 * entity_type + provider_id), because a provider id alone is not unique across
 * providers.
 *
 * Emitted numbers stay canonical-only. The member's own medium/position is used
 * solely to order rows that have no accepted match, which beats lexical
 * provider-id order without ever becoming a track number.
 */
export function listProviderAlbumFallbackTracks(
    database: { prepare: (sql: string) => { all: (...args: any[]) => unknown[] } },
    input: { provider: string; providerAlbumId: string; releaseMbid: string | null },
): ProviderAlbumFallbackTrackRow[] {
    return database.prepare(`
        SELECT
            CAST(pi.provider_id AS TEXT) AS provider_id,
            COALESCE(NULLIF(TRIM(t.title), ''), pi.title) AS title,
            recording.disambiguation AS canonical_disambiguation,
            pi.version,
            t.position AS track_number,
            t.medium_position AS volume_number
        FROM ProviderEditionMembers member
        JOIN ProviderItems release_item
            ON release_item.id = member.provider_edition_item_id
           AND release_item.entity_type = 'release'
           AND release_item.provider = ?
           AND release_item.provider_id = CAST(? AS TEXT)
        JOIN ProviderItems pi
            ON pi.id = member.member_item_id
           AND pi.entity_type = 'track'
           AND pi.provider = release_item.provider
        LEFT JOIN ProviderTrackMatches track_match
            ON track_match.id = (
                SELECT candidate.id
                FROM ProviderTrackMatches candidate
                JOIN ProviderEditionMatches candidate_release_match
                  ON candidate_release_match.id = candidate.provider_edition_match_id
                 AND candidate_release_match.provider_edition_item_id = release_item.id
                 AND candidate_release_match.match_state = 'accepted'
                JOIN AlbumEditions candidate_release
                  ON candidate_release.id = candidate_release_match.edition_id
                WHERE candidate.provider_edition_member_id = member.id
                  AND candidate.match_state = 'accepted'
                  AND (? IS NULL OR candidate_release.mbid = ?)
                  AND NOT EXISTS (
                    SELECT 1
                    FROM ProviderTrackMatches conflicting
                    JOIN ProviderEditionMatches conflicting_release_match
                      ON conflicting_release_match.id = conflicting.provider_edition_match_id
                     AND conflicting_release_match.provider_edition_item_id = release_item.id
                     AND conflicting_release_match.match_state = 'accepted'
                    JOIN AlbumEditions conflicting_release
                      ON conflicting_release.id = conflicting_release_match.edition_id
                    WHERE conflicting.provider_edition_member_id = member.id
                      AND conflicting.match_state = 'accepted'
                      AND (? IS NULL OR conflicting_release.mbid = ?)
                      AND conflicting.track_id IS NOT candidate.track_id
                  )
                ORDER BY
                  CASE WHEN candidate.decision_source = 'manual' THEN 0 ELSE 1 END,
                  candidate.confidence DESC,
                  candidate.id
                LIMIT 1
            )
        LEFT JOIN Tracks t
            ON t.id = track_match.track_id
        LEFT JOIN Recordings recording
            ON recording.id = COALESCE(track_match.recording_id, t.recording_id)
        ORDER BY
            COALESCE(t.medium_position, member.medium_position, 1),
            COALESCE(t.position, member.position, 999999),
            pi.provider_id
    `).all(
        input.provider,
        input.providerAlbumId,
        input.releaseMbid,
        input.releaseMbid,
        input.releaseMbid,
        input.releaseMbid,
    ) as ProviderAlbumFallbackTrackRow[];
}

type DownloadCommand = DownloadTrackCommand | DownloadVideoCommand | DownloadAlbumCommand;
type DownloadJobType = Extract<DownloadMediaType, 'track' | 'video' | 'album'>;

export function applyFallbackOfferToPayload(
    payload: DownloadCommand,
    type: DownloadJobType,
    offer: RankedDownloadOffer,
): DownloadCommand {
    let url: string | null = null;
    try {
        url = buildStreamingMediaUrl(type, offer.providerId, offer.provider);
    } catch {
        // A URL belongs to the provider that minted it. Clearing it is safer
        // than describing the fallback provider with the failed provider's URL.
    }
    const remappedTrackOffers = type === "album"
        && Array.isArray((payload as DownloadAlbumCommand).trackOffers)
        && (payload as DownloadAlbumCommand).trackOffers!.length > 0
        ? remapAlbumTrackOffersForFallback(
            (payload as DownloadAlbumCommand).trackOffers!,
            offer,
            (payload as DownloadAlbumCommand).slot,
        )
        : undefined;
    if (type === "album" && Array.isArray((payload as DownloadAlbumCommand).trackOffers)
        && (payload as DownloadAlbumCommand).trackOffers!.length > 0 && !remappedTrackOffers) {
        throw new Error(
            `Fallback album ${offer.provider}:${offer.providerId} does not have one exact offer context for every requested track`,
        );
    }
    return {
        ...payload,
        provider: offer.provider,
        streamingSource: offer.provider,
        providerId: offer.providerId,
        quality: offer.quality ?? null,
        url,
        ...(remappedTrackOffers ? { trackOffers: remappedTrackOffers } : {}),
    } as unknown as DownloadCommand;
}
type DownloadOrImportCommand = DownloadCommand | ImportDownloadCommand;
export type ImportJob = CommandModelOf<typeof CommandNames.ImportDownload>;

/** State for a single in-flight download slot (keyed by command id). */
type ActiveDownload = {
    provider: string;
    type: DownloadJobType;
    providerId: string;
    /** Opaque ownership token for this exact durable execution attempt. */
    workerId: string;
    abortController: AbortController;
    downloadPath?: string;
    cancelRequested: boolean;
    /** Download-slot phases of this attempt; the import adds its own on completion. */
    timer: PhaseTimer;
};

const MAX_RETRY_ATTEMPTS = readIntEnv('DISCOGENIUS_DOWNLOAD_MAX_RETRY_ATTEMPTS', 3, 1);
const BUSY_LOG_THROTTLE_MS = readIntEnv('DISCOGENIUS_DOWNLOAD_BUSY_LOG_THROTTLE_MS', 30_000, 0);
const FREE_SPACE_RECHECK_MS = 60_000;
const MAX_PENDING_IMPORTS = readIntEnv('DISCOGENIUS_MAX_PENDING_IMPORTS', 12, 1);
const DOWNLOAD_LEASE_MS = readIntEnv('DISCOGENIUS_DOWNLOAD_LEASE_MS', 90_000, 1_000);
/** How long shutdown waits for running imports to finish. A killed import is
 * failed closed on restart once it changed files (it may have moved half an
 * album), so finishing it is worth most of the stop grace period (compose:
 * 180s). Imports on the HDD take 1-3 minutes. */
const SHUTDOWN_IMPORT_DRAIN_MS = readIntEnv('DISCOGENIUS_SHUTDOWN_IMPORT_DRAIN_MS', 140_000, 0);

/** Wait until every running import settles, or until the deadline. Returns the
 * command ids still running when it gave up. Never throws: an import's own
 * failure is recorded by the import itself. */
export async function drainActiveImports(
    running: ReadonlyMap<number, { promise: Promise<unknown> }>,
    deadlineMs: number,
): Promise<number[]> {
    const ids = [...running.keys()];
    if (ids.length === 0) return [];
    const settled = new Set<number>();
    let timer: NodeJS.Timeout | undefined;
    const allDone = Promise.all(ids.map((id) => Promise.resolve(running.get(id)!.promise)
        .catch(() => undefined)
        .then(() => { settled.add(id); })));
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, deadlineMs); });
    await Promise.race([allDone, timeout]);
    clearTimeout(timer);
    return ids.filter((id) => !settled.has(id));
}

const DOWNLOAD_WORKER_GENERATION_KEY = 'discogeniusDownloadWorkerGeneration';
/** One id per download worker generation, minted by the proxy that spawns it.
 * Docker reuses the same pid, so a pid prefix would treat the previous boot's
 * still-live import lease as ours and skip CAS. */
export const importWorkerInstanceId = String(
    (workerData as Record<string, unknown> | null)?.[DOWNLOAD_WORKER_GENERATION_KEY] || randomUUID(),
);
const DOWNLOAD_HEARTBEAT_MS = readIntEnv(
    'DISCOGENIUS_DOWNLOAD_HEARTBEAT_MS',
    Math.max(1_000, Math.floor(DOWNLOAD_LEASE_MS / 3)),
    250,
);
const DOWNLOAD_NO_PROGRESS_MS = readIntEnv(
    'DISCOGENIUS_DOWNLOAD_NO_PROGRESS_MS',
    30 * 60_000,
    1_000,
);
const DOWNLOAD_WATCHDOG_MS = readIntEnv('DISCOGENIUS_DOWNLOAD_WATCHDOG_MS', 30_000, 250);
const DOWNLOAD_RECOVERY_MAX_ATTEMPTS = readIntEnv(
    'DISCOGENIUS_DOWNLOAD_RECOVERY_MAX_ATTEMPTS',
    3,
    1,
);
export const IMPORT_REPARK_MAX_ATTEMPTS = readIntEnv(
    'DISCOGENIUS_IMPORT_REPARK_MAX_ATTEMPTS',
    3,
    1,
);
const DOWNLOAD_RECOVERY_RETRY_MS = readIntEnv(
    'DISCOGENIUS_DOWNLOAD_RECOVERY_RETRY_MS',
    5_000,
    0,
);
const IMPORT_ADMISSION_WATCHDOG_MS = readIntEnv(
    'DISCOGENIUS_IMPORT_ADMISSION_WATCHDOG_MS',
    60_000,
    1_000,
);
export const DOWNLOAD_WORKER_MARKER = "discogeniusDownloadWorker" as const;

type DurableImportHandoff = {
    readyAt?: string;
    importPayload: ImportDownloadCommand;
    resolved: { title: string; artist: string; cover: string | null };
    executionStartedAt?: string | null;
    /** TrackFiles ids the import had already placed before artwork, lyrics, or tags. */
    importTouchedFileIds?: number[];
    /** 1 = this attempt writes libraryMutationStartedAt before its first file change. */
    mutationCheckpoint?: number;
    libraryMutationStartedAt?: string | null;
    /** Number of times recovery reparked this import after an interruption. */
    reparkCount?: number;
};

type InterruptedDownloadRow = {
    id: number;
    name: (typeof DOWNLOAD_OR_IMPORT_COMMAND_NAMES)[number];
    worker_id: string | null;
    attempt: number;
    progress_phase: string | null;
    payload: string | Record<string, unknown> | null;
};

function parseCommandPayload(value: InterruptedDownloadRow['payload']): Record<string, any> {
    if (!value) return {};
    if (typeof value === 'object') return value as Record<string, any>;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function isUnsafeInterruptedImport(payload: Record<string, any>): boolean {
    const state = String(payload.downloadState?.state || '');
    const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
    return state === 'importing' || Boolean(handoff?.executionStartedAt);
}

/** Started, but killed before touching staged or library files (for example
 * while waiting for a disk permit during shutdown). Safe to run again. */
function isUntouchedInterruptedImport(payload: Record<string, any>): boolean {
    const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
    return Boolean(handoff?.executionStartedAt)
        && handoff?.mutationCheckpoint === 1
        && !handoff.libraryMutationStartedAt
        && !(Array.isArray(handoff.importTouchedFileIds) && handoff.importTouchedFileIds.length > 0)
        && Boolean(handoff.importPayload);
}

/** Put an interrupted import back in its parked importPending shape, ownerless,
 * so the scheduler re-adopts it on the same attempt. Bounded by IMPORT_REPARK_MAX_ATTEMPTS. */
function reparkUntouchedImport(id: number, payload: Record<string, any>, now: Date): boolean {
    const handoff = payload.downloadImportHandoff as DurableImportHandoff;
    const reparkCount = (Number(handoff.reparkCount) || 0) + 1;
    const nowTimestamp = now.toISOString();
    const next = {
        ...payload,
        downloadState: { ...(payload.downloadState || {}), state: 'importPending', statusMessage: 'Waiting to import' },
        downloadImportHandoff: {
            ...handoff,
            executionStartedAt: null,
            libraryMutationStartedAt: null,
            reparkCount,
        },
    };
    const result = db.prepare(`
        UPDATE commands
        SET payload = ?, worker_id = NULL, lease_expires_at = NULL,
            progress_phase = 'waiting to import', blocked_reason = 'waiting on import slot',
            last_progress_at = ?, updated_at = ?
        WHERE id = ? AND status = 'started'
    `).run(JSON.stringify(next), nowTimestamp, nowTimestamp, id);
    return result.changes === 1;
}

function isParkedImportPending(payload: Record<string, any>, progressPhase?: string | null): boolean {
    const state = String(payload.downloadState?.state || '');
    const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
    return state === 'importPending' && !handoff?.executionStartedAt && progressPhase !== 'importing';
}

/**
 * Recover attempts owned by a dead dedicated download worker.
 *
 * Provider downloads and import handoffs are resumed. Organize moves whatever
 * is still in the workspace and replaces a destination that is already there,
 * so an interrupted import is run again instead of left half-applied, up to
 * IMPORT_REPARK_MAX_ATTEMPTS before failing cleanly for operator retry.
 */
export function recoverInterruptedDownloadAttempts(
    reason: string,
    now: Date = new Date(),
    /** Rows the watchdog flagged. A flagged parked handoff counts as a repark. */
    flagged: ReadonlySet<number> = new Set(),
    onlyFlagged = false,
): { requeued: number; failed: number; ignored: number } {
    const rows = db.prepare(`
        SELECT id, name, worker_id, attempt, progress_phase, payload
        FROM commands
        WHERE status = 'started'
          AND name IN (${DOWNLOAD_OR_IMPORT_COMMAND_NAMES.map(() => '?').join(',')})
        ORDER BY id ASC
    `).all(...DOWNLOAD_OR_IMPORT_COMMAND_NAMES) as InterruptedDownloadRow[];

    let requeued = 0;
    let failed = 0;
    let ignored = 0;

    for (const row of rows) {
        if (onlyFlagged && !flagged.has(row.id)) continue;
        const payload = parseCommandPayload(row.payload);
        const parked = isParkedImportPending(payload, row.progress_phase);
        if (parked && !flagged.has(row.id)) {
            // The scheduler re-adopts this handoff in place. Requeueing it would
            // burn an attempt and leave status='queued', which is the only shape
            // the old recovery claim could see.
            continue;
        }

        const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
        const reparkCount = Number(handoff?.reparkCount) || 0;
        const claimedBeforeStart = row.progress_phase === 'importing' && Boolean(handoff?.importPayload);
        const interruptedImport = parked
            || isUntouchedInterruptedImport(payload)
            || isUnsafeInterruptedImport(payload)
            || claimedBeforeStart;

        if (interruptedImport && handoff?.importPayload && reparkCount < IMPORT_REPARK_MAX_ATTEMPTS) {
            if (reparkUntouchedImport(row.id, payload, now)) requeued += 1;
            else ignored += 1;
            continue;
        }

        const owner = row.worker_id || `download-restart-recovery:${row.id}:${randomUUID()}`;
        if (!row.worker_id) {
            const adopted = db.prepare(`
                UPDATE commands
                SET worker_id = ?
                WHERE id = ? AND status = 'started' AND worker_id IS NULL
            `).run(owner, row.id);
            if (adopted.changes === 0) {
                ignored += 1;
                continue;
            }
        }

        const currentAttempt = Math.max(1, Number(row.attempt) || 1);
        const failReason = interruptedImport && reparkCount >= IMPORT_REPARK_MAX_ATTEMPTS
            ? `${reason}; import was interrupted ${reparkCount} time(s) and failed cleanly so it can be retried`
            : interruptedImport
                ? `${reason}; import execution may have partially mutated library files and was not replayed`
                : reason;

        if (interruptedImport) {
            const failedPayload = {
                ...payload,
                downloadState: {
                    ...(payload.downloadState || {}),
                    state: 'importFailed',
                    statusMessage: failReason,
                },
            };
            db.prepare(`
                UPDATE commands
                SET payload = ?
                WHERE id = ? AND status = 'started' AND worker_id = ?
            `).run(JSON.stringify(failedPayload), row.id, owner);
        }

        const recovery = CommandQueueManager.recoverOwnedCommand({
            id: row.id,
            workerId: owner,
            reason: failReason,
            // Setting maxAttempts to the current attempt makes the recovery API
            // take its visible poison/fail branch for capped/unsafe imports.
            // Parked importPending rows are skipped above and never reach this call.
            maxAttempts: interruptedImport
                ? currentAttempt
                : DOWNLOAD_RECOVERY_MAX_ATTEMPTS,
            retryDelayMs: interruptedImport ? 0 : DOWNLOAD_RECOVERY_RETRY_MS,
            now,
        });
        if (recovery.outcome === 'requeued') requeued += 1;
        else if (recovery.outcome === 'failed') {
            failed += 1;
            if (interruptedImport) queueImportTagRepair(row.id, payload);
        }
        else ignored += 1;
    }

    return { requeued, failed, ignored };
}

/** A poisoned import may have tagged only part of the album. Retag exactly
 * the files it had already placed. Older in-flight rows have no id list, and
 * inventing a library-wide retag would be worse than leaving them for a person. */
function queueImportTagRepair(commandId: number, payload: Record<string, any>): void {
    const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
    const ids = Array.from(new Set(
        (Array.isArray(handoff?.importTouchedFileIds) ? handoff.importTouchedFileIds : [])
            .map((id) => Number(id))
            .filter((id) => Number.isInteger(id) && id > 0),
    ));
    if (ids.length === 0) return;
    CommandQueueManager.enqueueOrCoalesceRetagFiles(
        ids,
        `import-tag-repair:${commandId}`,
    );
}

// Docker: tiddl/ffmpeg installed globally via Dockerfile. Local dev resolves them from PATH (TIDDL_BIN override supported).

/**
 * Enhanced Download Processor with real-time progress tracking
 * Emits events for SSE streaming to frontend
 */

/** States that must be flushed to DB immediately (terminal / transition states). */
const IMMEDIATE_FLUSH_STATES = new Set<string>([
    'completed', 'failed', 'importFailed', 'importPending', 'importing',
]);

/** Minimum interval between DB writes for a single job's progress (ms). */
const PROGRESS_WRITE_INTERVAL_MS = 1_000;

export class DownloadProcessor {
    private isPaused: boolean = process.env.DISCOGENIUS_START_PAUSED === '1';
    private spaceShortage: string | null = null;
    private stopHeartbeat?: () => Promise<void>;
    private lastBusyLogAt: number = 0;
    private queueEventsSubscribed: boolean = false;
    private admissionCursor: QueueRankRow | null = null;
    private schedulingQueued = false;
    private restartAdmissionQueued = false;
    private admissionVerificationRunning = false;
    private admissionEpoch = 0;
    private queueProcessingPromise: Promise<void> | null = null;
    private queuePendingRestart: boolean | null = null;

    /**
     * Active downloads keyed by command id. Each service has its own limit,
     * so a slow one never holds up another; imports that pile up stop them all.
     */
    private activeDownloads = new Map<number, ActiveDownload>();

    /** Tracks the active import phase per command (runs in its own slot alongside downloads, Tidarr-style). */
    private activeImports = new Map<number, {
        providerId: string;
        type: string;
        workerId: string;
        promise: Promise<void>;
    }>();
    private explicitlyCancelledDownloads = new Set<number>();
    /**
     * An import reads the database and writes media files synchronously, so the
     * download worker thread replaces this with a run on a command worker:
     * otherwise one slow read stops the other import and every download.
     */
    runImport = (job: ImportJob, onProgress: (state: unknown) => void): Promise<unknown> =>
        DownloadedTracksImportService.process(job, {
            updateState: onProgress,
            isCancelled: () => this.explicitlyCancelledDownloads.has(job.id),
        });
    /** Attempt owner retained across download → pending import → active import. */
    private attemptOwners = new Map<number, string>();
    /** Every owner token this process minted. Clearing attemptOwners must not
     * forget that a live handoff still belongs to this worker. */
    private mintedAttemptOwners = new Set<string>();
    private importAdmissionWatchdog?: NodeJS.Timeout;

    // Download commands whose download phase finished and are waiting for an
    // import slot. The command stays 'started' throughout (one queue entity
    // spanning download → import, Lidarr TrackedDownload-style); it only leaves
    // the active queue for History when the import completes/fails. The DB row
    // is the source of truth: a scheduling pass re-adopts any replayable
    // handoff this list lost. Entries leave the list only when the import
    // starts, the durable row is terminal, or another live owner holds it.
    private pendingImports: Array<{
        commandId: number;
        providerId: string;
        type: DownloadJobType;
        importPayload: ImportDownloadCommand;
        resolved: { title: string; artist: string; cover: string | null };
        workerId: string;
    }> = [];

    // ── Progress write coalescing ───────────────────────────────────
    // Buffers the latest in-flight progress state per job and flushes
    // to SQLite at most once per PROGRESS_WRITE_INTERVAL_MS, reducing
    // DB round-trips from every CLI progress tick to ≤1/s per job.
    // Terminal states (completed/failed/…) always flush immediately.
    private progressBuffer = new Map<number, {
        workerId?: string;
        state: Parameters<DownloadProcessor['writeDownloadState']>[1];
    }>();
    private progressFlushTimer?: NodeJS.Timeout;
    private lastProgressBusyLogAt: number = 0;

    private retryWakeTimer?: NodeJS.Timeout;
    private suspended = false;

    private armRetryWake(): void {
        clearTimeout(this.retryWakeTimer);
        this.retryWakeTimer = undefined;
        if (this.suspended || process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') return;
        const next = db.prepare(`
            SELECT MIN((julianday(retry_after) - julianday('now')) * 86400000.0) AS delay
            FROM commands WHERE status = 'queued'
              AND name IN (${DOWNLOAD_COMMAND_NAMES.map(() => '?').join(',')})
              AND julianday(retry_after) > julianday('now')
        `).get(...DOWNLOAD_COMMAND_NAMES) as { delay: number | null };
        const delay = Math.min(next.delay ?? Infinity, this.spaceShortage ? FREE_SPACE_RECHECK_MS : Infinity);
        if (delay === Infinity) return;
        this.retryWakeTimer = setTimeout(() => {
            this.retryWakeTimer = undefined;
            this.scheduleNext();
        }, Math.min(2_147_483_647, Math.max(1, Math.ceil(delay))));
        this.retryWakeTimer.unref();
    }

    private scheduleNext(restartAdmission = true): void {
        this.restartAdmissionQueued ||= restartAdmission;
        if (this.schedulingQueued) return;
        this.schedulingQueued = true;
        setImmediate(() => {
            this.schedulingQueued = false;
            const restart = this.restartAdmissionQueued;
            this.restartAdmissionQueued = false;
            this.processQueue(restart).catch((error) => {
                console.error('[DOWNLOAD-PROCESSOR] Error scheduling next queue item:', error);
            });
        });
    }

    private startHeartbeatLoop(): void {
        if (this.stopHeartbeat) return;
        this.stopHeartbeat = startExecutionHeartbeat({
            intervalMs: DOWNLOAD_HEARTBEAT_MS,
            onHeartbeat: () => parentPort?.postMessage({ kind: 'alive' } satisfies DownloadWorkerToMainMessage),
            renew: () => withSqliteWriteGate(() => this.renewOwnedAttemptLeases(), "download:heartbeat"),
            onError: (error) => console.warn('[DOWNLOAD-PROCESSOR] Lease renewal failed:', error),
        });
    }

    private renewOwnedAttemptLeases(now: Date = new Date()): void {
        const owned = new Map<number, string>();
        for (const [commandId, entry] of this.activeDownloads) {
            owned.set(commandId, entry.workerId);
        }
        for (const [commandId, entry] of this.activeImports) {
            if (entry.workerId) owned.set(commandId, entry.workerId);
        }
        for (const entry of this.pendingImports) {
            owned.set(entry.commandId, entry.workerId);
        }

        for (const [commandId, workerId] of owned) {
            if (CommandQueueManager.renewLease(
                commandId,
                workerId,
                DOWNLOAD_LEASE_MS,
                now,
            )) {
                continue;
            }

            // Ownership was retired by cancellation/recovery. Provider work
            // can be aborted; import callbacks are ownership-guarded and the
            // main watchdog terminates this worker before retrying anything.
            const download = this.activeDownloads.get(commandId);
            if (download) {
                download.cancelRequested = true;
                download.abortController.abort();
            }
        }
    }

    private makeAttemptOwner(commandId: number): string {
        const workerId = `download-attempt:${importWorkerInstanceId}:${commandId}:${randomUUID()}`;
        this.mintedAttemptOwners.add(workerId);
        return workerId;
    }

    private ownsImportWorker(workerId: string | null | undefined): boolean {
        if (!workerId) return false;
        if (this.mintedAttemptOwners.has(workerId)) return true;
        for (const owner of this.attemptOwners.values()) {
            if (owner === workerId) return true;
        }
        // Same boot, new in-memory queue: the token still names this start.
        // A previous boot's pid token does not, even when the pid matches.
        return workerId.startsWith(`download-attempt:${importWorkerInstanceId}:`);
    }

    private leaseIsLive(leaseExpiresAt: string | null | undefined, now: Date): boolean {
        if (!leaseExpiresAt) return false;
        const expiresAt = parseSqliteDate(leaseExpiresAt);
        return expiresAt > now.getTime();
    }

    private claimDownloadJob(job: CommandModel): CommandModel | null {
        const workerId = this.makeAttemptOwner(job.id);
        const claimed = CommandQueueManager.claimForExecution(
            job.id,
            workerId,
            DOWNLOAD_LEASE_MS,
        );
        if (!claimed) return null;
        this.attemptOwners.set(job.id, workerId);
        return claimed;
    }

    private clearAttempt(commandId: number, workerId?: string): void {
        if (!workerId || this.attemptOwners.get(commandId) === workerId) {
            this.attemptOwners.delete(commandId);
        }
        const buffered = this.progressBuffer.get(commandId);
        if (!workerId || buffered?.workerId === workerId) {
            this.progressBuffer.delete(commandId);
        }
    }

    /**
     * Fire-and-forget an import job. Runs in a dedicated import slot alongside
     * the download slot (Lidarr/Tidarr-style: 1 download + 1 import in parallel).
     */
    private dispatchImportPhase(entry: {
        commandId: number;
        providerId: string;
        type: DownloadJobType;
        importPayload: ImportDownloadCommand;
        resolved: { title: string; artist: string; cover: string | null };
        workerId?: string;
    }): void {
        const { commandId, providerId, type, importPayload, resolved } = entry;

        const command = CommandQueueManager.get(commandId);
        const workerId = entry.workerId || command?.worker_id || this.attemptOwners.get(commandId);
        if (
            !command
            || command.status !== 'started'
            || (workerId && command.worker_id && command.worker_id !== workerId)
        ) {
            // The claim already reserved the disk. Put that reservation back
            // when this attempt will not run, or the row stays progress_phase
            // 'importing' with nobody in activeImports.
            if (workerId) this.releaseStuckImportReservation(commandId, workerId);
            // Never let a retired attempt delete a workspace now owned by a
            // replacement. Explicit cancellation performs its own safe cleanup.
            this.scheduleNext();
            return;
        }
        if (workerId) this.attemptOwners.set(commandId, workerId);

        console.log(`[DOWNLOAD-PROCESSOR] Importing command #${commandId}: ${type} ${providerId} (${this.activeImports.size + 1}/${MAX_CONCURRENT_IMPORTS} slots)`);

        const emitImportProgress = (state: any) => {
            this.persistDownloadState(commandId, state, workerId);
            const currentJob = CommandQueueManager.get(commandId);
            // The database may lag while another worker writes. Publish the
            // accumulated in-memory track states, not the last persisted batch.
            let tracks = this.getProgressTracksForEvent(commandId, state.tracks);
            if (tracks && tracks.length > 0 && (state.currentProviderTrackId || state.currentTrackNum != null || state.currentTrack)) {
                tracks = applyTrackProgress(tracks, state);
            }
            downloadEvents.emitProgress(commandId, {
                providerId,
                type,
                quality: importPayload?.quality ?? null,
                title: resolved.title,
                artist: resolved.artist,
                cover: resolved.cover,
                progress: state.progress !== undefined
                    ? state.progress
                    : (currentJob?.progress ?? null),
                currentFileNum: state.currentFileNum,
                totalFiles: state.totalFiles,
                currentTrack: state.currentTrack,
                currentProviderTrackId: state.currentProviderTrackId,
                currentTrackNum: state.currentTrackNum,
                currentVolumeNum: state.currentVolumeNum,
                trackProgress: state.trackProgress,
                trackStatus: state.trackStatus,
                statusMessage: state.statusMessage,
                state: state.state,
                tracks,
            });
        };

        // The import runs the ImportDownload handler on the same command id.
        // We pass a transient job whose NAME selects the import handler on the
        // command worker, while the persisted command row
        // stays the DownloadAlbum/Track/Video command in its import phase — so
        // there is exactly one queue entity for the whole lifecycle.
        const importJob = {
            ...command,
            name: CommandNames.ImportDownload,
            payload: importPayload,
            worker_id: workerId ?? command.worker_id,
        } as CommandModelOf<typeof CommandNames.ImportDownload>;

        const existingHandoff = (command.payload as { downloadImportHandoff?: DurableImportHandoff }).downloadImportHandoff;
        const readyAt = Date.parse(existingHandoff?.readyAt ?? "");
        const importWaitMs = Number.isFinite(readyAt) ? Math.max(0, Date.now() - readyAt) : 0;
        const importPromise = (async () => {
            try {
                const handoff: DurableImportHandoff = {
                    ...(existingHandoff?.readyAt ? { readyAt: existingHandoff.readyAt } : {}),
                    ...(existingHandoff?.reparkCount ? { reparkCount: existingHandoff.reparkCount } : {}),
                    importPayload,
                    resolved,
                    executionStartedAt: new Date().toISOString(),
                    mutationCheckpoint: 1,
                };
                await withSqliteWriteGate(() => {
                    const phaseUpdate = CommandQueueManager.updateState(commandId, {
                        workerId,
                        payloadPatch: { downloadImportHandoff: handoff } as any,
                        progressPhase: 'importing',
                        blockedReason: 'waiting on disk',
                    });
                    if (!phaseUpdate) {
                        throw new Error('Import attempt lost durable ownership before execution');
                    }
                    this.persistDownloadState(commandId, {
                        state: 'importing',
                        statusMessage: 'Importing downloaded media',
                    }, workerId);
                }, 'download:import-start');

                const importStartedAt = performance.now();
                await this.runImport(importJob, emitImportProgress);
                const importMs = performance.now() - importStartedAt;
                await withSqliteWriteGate(() => CommandQueueManager.updateState(commandId, {
                    workerId,
                    payloadPatch: { phaseTimings: addPhaseTimings({ ...CommandQueueManager.get(commandId)?.payload.phaseTimings },
                        { importWaitMs, importMs, totalMs: importWaitMs + importMs }) },
                }), 'download:phase-timings');

                const completed = await this.completeAttempt(commandId, workerId);
                if (!completed) {
                    console.warn(`[DOWNLOAD-PROCESSOR] Ignoring late import completion for retired attempt ${workerId || 'legacy'} on command #${commandId}`);
                    this.activeImports.delete(commandId);
                    this.clearAttempt(commandId, workerId);
                    return;
                }
                const { waitJobId } = completed;
                this.activeImports.delete(commandId);
                this.clearAttempt(commandId, workerId);
                downloadEvents.emitCompleted(commandId, {
                    providerId,
                    type,
                    quality: importPayload?.quality ?? null,
                    title: resolved.title,
                    artist: resolved.artist,
                    cover: resolved.cover,
                }, waitJobId);
                console.log(`[DOWNLOAD-PROCESSOR] Completed download+import for ${type} ${providerId} (command #${commandId})`);
                // Identity/album refresh after the plan is released; network-bound,
                // so it never holds the disk slot or blocks the next import.
                void resolveImportedCatalogIdentity(type, String(importPayload.providerId || providerId), importPayload.provider || null);
            } catch (error: any) {
                if (error?.name === 'ImportDownloadCancelledError' || error?.constructor?.name === 'ImportDownloadCancelledError') {
                    console.log(`[DOWNLOAD-PROCESSOR] Import command #${commandId} cancelled (${error.message})`);
                    await withSqliteWriteGate(() => {
                        CommandQueueManager.cancel(commandId);
                        DownloadWaitQueue.removeByCommandId(commandId);
                    }, 'download:import-cancel');
                    this.clearAttempt(commandId, workerId);

                    const downloadPath = importPayload.path;
                    if (downloadPath) {
                        await this.cleanupDownloadSourcePath(downloadPath);
                    }
                } else if (await this.tryRequeueMissingImportFiles(commandId, workerId, error)) {
                    this.activeImports.delete(commandId);
                    this.clearAttempt(commandId, workerId);
                    return;
                } else {
                    console.error(`[DOWNLOAD-PROCESSOR] Failed to import command #${commandId}:`, error);
                    const failed = await this.failAttempt(commandId, error?.message || 'Unknown import error', {
                        progress: command.progress,
                        statusMessage: error?.message || 'Import failed',
                        state: 'importFailed',
                    }, workerId);
                    if (!failed) {
                        console.warn(`[DOWNLOAD-PROCESSOR] Ignoring late import failure for retired attempt ${workerId || 'legacy'} on command #${commandId}`);
                        this.activeImports.delete(commandId);
                        this.clearAttempt(commandId, workerId);
                        return;
                    }
                    this.clearAttempt(commandId, workerId);
                    downloadEvents.emitFailed(commandId, {
                        providerId,
                        type,
                        quality: importPayload?.quality ?? null,
                        title: resolved.title,
                        artist: resolved.artist,
                        cover: resolved.cover,
                        error: error?.message || 'Unknown import error',
                        state: 'importFailed',
                    }, DownloadWaitQueue.getIdByCommandId(commandId));

                    // Preserve staging after an import error. The importer may
                    // already have moved/tagged a subset of files; without an
                    // operation journal, deleting or replaying the remainder is
                    // less safe than failing visibly for operator inspection.
                }
            } finally {
                this.activeImports.delete(commandId);
                this.clearAttempt(commandId, workerId);
                downloadEvents.emitQueueStatus(this.isPaused);
                // An import slot freed up — check for more pending imports/downloads.
                this.scheduleNext();
            }
        })();

        this.activeImports.set(commandId, {
            providerId,
            type,
            workerId: workerId || '',
            promise: importPromise,
        });
    }

    private async tryRequeueMissingImportFiles(
        commandId: number,
        workerId: string | undefined,
        error: unknown,
    ): Promise<boolean> {
        if (!isMissingImportFilesError(error)) return false;
        const current = CommandQueueManager.get(commandId);
        if (!current || current.status !== 'started') return false;
        if (workerId && current.worker_id && current.worker_id !== workerId) return false;
        const payload = (current.payload ?? {}) as Record<string, any>;
        const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
        // Never auto-redownload once library files may have been mutated.
        if (handoff?.libraryMutationStartedAt) return false;
        const attempt = Math.max(1, Number(current.attempt) || 1);
        if (attempt >= MAX_RETRY_ATTEMPTS) return false;
        if (DownloadWaitQueue.getByCommandId(commandId) == null) return false;

        const nowTimestamp = new Date().toISOString();
        const requeued = await withSqliteWriteGate(() => {
            const result = db.prepare(`
                UPDATE commands
                SET status = 'queued',
                    started_at = NULL,
                    completed_at = NULL,
                    updated_at = ?,
                    progress = 0,
                    progress_phase = 'retry scheduled',
                    progress_current = 0,
                    progress_total = 100,
                    worker_id = NULL,
                    heartbeat_at = NULL,
                    last_progress_at = ?,
                    lease_expires_at = NULL,
                    blocked_reason = 're-downloading missing import files',
                    retry_after = NULL,
                    last_retry_reason = ?,
                    error = NULL,
                    payload = json_remove(COALESCE(payload, '{}'), '$.downloadImportHandoff', '$.downloadState', '$.cancelRequested')
                WHERE id = ?
                  AND status = 'started'
                  AND (? IS NULL OR worker_id = ?)
            `).run(
                nowTimestamp,
                nowTimestamp,
                error instanceof Error ? error.message : String(error),
                commandId,
                workerId ?? null,
                workerId ?? null,
            );
            return result.changes === 1;
        }, 'download:requeue-missing-import');
        if (!requeued) return false;
        console.warn(`[DOWNLOAD-PROCESSOR] Staging files missing before library mutation on command #${commandId} (attempt ${attempt}/${MAX_RETRY_ATTEMPTS}); re-queueing fresh download`);
        return true;
    }

    private async completeAttempt(commandId: number, workerId?: string): Promise<{ waitJobId: number | null } | null> {
        return withSqliteWriteGate(() => {
            // Terminal state is durable workflow data, not lossy telemetry.
            // The final callback may have buffered behind another writer; do
            // not retire the command and discard that buffered completion.
            const buffered = this.progressBuffer.get(commandId);
            const snapshot = buffered && buffered.workerId === workerId ? buffered.state : {};
            this.writeDownloadState(commandId, { ...snapshot, state: 'completed', progress: 100 }, workerId);
            if (!CommandQueueManager.complete(commandId, workerId)) return null;
            return { waitJobId: DownloadWaitQueue.finishClaimed(commandId) };
        }, 'download:complete');
    }

    private async failAttempt(
        commandId: number,
        error: string,
        state: Parameters<DownloadProcessor['persistDownloadState']>[1],
        workerId?: string,
    ): Promise<boolean> {
        return withSqliteWriteGate(() => {
            const buffered = this.progressBuffer.get(commandId);
            const snapshot = buffered && buffered.workerId === workerId ? buffered.state : {};
            this.writeDownloadState(commandId, { ...snapshot, ...state }, workerId);
            return CommandQueueManager.fail(commandId, error, workerId);
        }, 'download:fail');
    }

    private logBusy(): void {
        if (BUSY_LOG_THROTTLE_MS <= 0) return;

        const now = Date.now();
        if (now - this.lastBusyLogAt >= BUSY_LOG_THROTTLE_MS) {
            this.lastBusyLogAt = now;
            console.log('[DOWNLOAD-PROCESSOR] Queue poll skipped: another download is still running');
        }
    }

    private async hasDownloadedMediaFiles(downloadPath?: string): Promise<boolean> {
        if (!downloadPath) return false;
        try {
            await fs.promises.access(downloadPath);
        } catch {
            return false;
        }

        const walk = async (dir: string): Promise<boolean> => {
            try {
                const entries = await fs.promises.readdir(dir, { withFileTypes: true });
                for (const entry of entries) {
                    const fullPath = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        if (await walk(fullPath)) return true;
                        continue;
                    }

                    const ext = path.extname(entry.name).toLowerCase();
                    if (['.flac', '.m4a', '.mp3', '.aac', '.wav', '.ogg', '.opus', '.aif', '.aiff', '.mp4', '.mkv', '.mov', '.m4v', '.webm', '.ts'].includes(ext)) {
                        return true;
                    }
                }
            } catch {
                // Ignore dir read errors
            }
            return false;
        };

        return walk(downloadPath);
    }

    private async cleanupDownloadSourcePath(downloadPath?: string): Promise<void> {
        if (!downloadPath) {
            return;
        }

        try {
            await fs.promises.rm(downloadPath, { recursive: true, force: true });
            console.log(`[DOWNLOAD-PROCESSOR] Cleaned up download source path: ${downloadPath}`);
            // job_* is gone; prune empty provider/id/type parents so /downloads does not bloat.
            removeEmptyParents(path.dirname(downloadPath), Config.getDownloadPath());
        } catch {
            // ignore cleanup errors
        }
    }

    private resolvePayloadProvider(payload?: DownloadCommand): string {
        return resolvePayloadProviderFromMetadata(payload);
    }




    private async ensureMetadataReady(
        providerId: string,
        type: 'track' | 'video' | 'album',
        payload?: DownloadCommand,
    ): Promise<void> {
        return ensureDownloadMetadataReady(providerId, type, payload);
    }

    private resolveDownloadMetadata(
        providerId: string,
        type: DownloadJobType,
        payload: DownloadCommand,
    ): Required<ResolvedDownloadMetadata> {
        return resolveDownloadMetadataFromModule(providerId, type, payload);
    }

    private resolveDownloadQuality(
        providerId: string,
        type: DownloadJobType,
        payload: DownloadCommand,
    ): string | null {
        return resolveDownloadQualityFromModule(providerId, type, payload);
    }

    private getCanonicalAlbumDownloadProgress(
        providerId: string,
        payload: DownloadCommand,
    ): { total: number; done: number } | null {
        return getCanonicalAlbumDownloadProgressFromMetadata(providerId, payload);
    }

    private isCanonicalProviderItemDownloaded(
        providerId: string,
        type: Extract<DownloadJobType, 'track' | 'video'>,
        payload: DownloadCommand,
    ): boolean {
        return isCanonicalProviderItemDownloadedFromMetadata(providerId, type, payload);
    }

    private persistDownloadState(commandId: number, state: {
        progress?: number | null;
        currentFileNum?: number;
        totalFiles?: number;
        currentTrack?: string;
        currentProviderTrackId?: string;
        currentTrackNum?: number;
        currentVolumeNum?: number;
        trackProgress?: number;
        trackStatus?: 'queued' | 'downloading' | 'completed' | 'error' | 'skipped';
        statusMessage?: string;
        state?: 'queued' | 'downloading' | 'completed' | 'failed' | 'paused' | 'importPending' | 'importing' | 'importFailed';
        speed?: string;
        eta?: string;
        size?: number;
        sizeleft?: number;
        tracks?: {
            title: string;
            trackNum?: number;
            volumeNum?: number;
            status: 'queued' | 'downloading' | 'completed' | 'error' | 'skipped';
            importStatus?: 'imported' | 'missing' | 'failed';
            reason?: string;
            providerTrackId?: string;
        }[];
        outcome?: 'ok' | 'completedWithWarning';
        warningMessage?: string;
        primaryProvider?: string;
        fallbackProvider?: string;
        /** Same displayed percent, new file. Forces last_progress_at and the lease forward. */
        subphaseTick?: boolean;
    }, workerId: string | undefined = this.attemptOwners.get(commandId)) {
        // Merge into any buffered snapshot instead of replacing it: progress
        // events are partial (a per-track update carries no statusMessage; a
        // status line carries no trackProgress), and only the state present at
        // the flush tick gets written. Replacement would let a later generic
        // line wipe the per-track fields before they ever persist.
        const bufferedEntry = this.progressBuffer.get(commandId);
        const buffered = bufferedEntry && bufferedEntry.workerId === workerId
            ? bufferedEntry.state
            : undefined;
        const merged: Record<string, unknown> = buffered ? { ...buffered } : {};
        // A new current track invalidates the previous track's progress; don't
        // let the old percent bleed onto the next track.
        if (
            (state.currentProviderTrackId !== undefined && state.currentProviderTrackId !== merged.currentProviderTrackId)
            || (state.currentProviderTrackId === undefined && state.currentTrack !== undefined && state.currentTrack !== merged.currentTrack)
        ) {
            delete merged.trackProgress;
            delete merged.trackStatus;
        }
        for (const [key, value] of Object.entries(state)) {
            if (value !== undefined) {
                merged[key] = value;
            }
        }
        if (typeof merged.warningMessage === "string" && merged.warningMessage.trim().length > 0 && !merged.outcome) {
            merged.outcome = "completedWithWarning";
        }
        // Reduce every partial event before coalescing. Keeping only the last
        // scalar event would lose other tracks completed during this interval.
        const tracks = state.tracks ?? buffered?.tracks ?? this.getProgressTracksForEvent(commandId);
        if (tracks) merged.tracks = applyTrackProgress(tracks, state);
        const subphaseTick = state.subphaseTick === true;
        delete merged.subphaseTick;
        const snapshot = merged as typeof state;
        if (subphaseTick) snapshot.subphaseTick = true;

        // Terminal / transition states bypass the buffer and write immediately.
        if (state.state && IMMEDIATE_FLUSH_STATES.has(state.state)) {
            // Flush any pending buffered state for this job first so the
            // immediate write always represents the latest snapshot.
            this.progressBuffer.delete(commandId);
            const toWrite = subphaseTick ? { ...snapshot, subphaseTick: true } : snapshot;
            if (!this.tryWriteDownloadState(commandId, toWrite, workerId)) {
                this.progressBuffer.set(commandId, { workerId, state: snapshot });
                this.ensureProgressFlushTimer();
            }
            return;
        }

        // Buffer the latest in-flight progress for this job.
        this.progressBuffer.set(commandId, { workerId, state: snapshot });
        this.ensureProgressFlushTimer();
    }

    private getProgressTracksForEvent(commandId: number, stateTracks?: {
        title: string;
        trackNum?: number;
        status: 'queued' | 'downloading' | 'completed' | 'error' | 'skipped';
        providerTrackId?: string;
    }[]): {
        title: string;
        trackNum?: number;
        status: 'queued' | 'downloading' | 'completed' | 'error' | 'skipped';
        providerTrackId?: string;
    }[] | undefined {
        if (stateTracks?.length) {
            return stateTracks;
        }

        const bufferedTracks = this.progressBuffer.get(commandId)?.state.tracks;
        if (Array.isArray(bufferedTracks) && bufferedTracks.length > 0) {
            return bufferedTracks;
        }

        const currentJob = CommandQueueManager.get(commandId);
        const currentDownloadState = (currentJob?.payload?.downloadState as Record<string, unknown> | undefined) || {};
        const storedTracks = currentDownloadState.tracks;
        return Array.isArray(storedTracks) && storedTracks.length > 0
            ? storedTracks as ReturnType<DownloadProcessor['getProgressTracksForEvent']>
            : undefined;
    }

    /** Compute the next state update outside the SQLite write gate. */
    private buildDownloadStateUpdate(commandId: number, state: {
        progress?: number | null;
        currentFileNum?: number;
        totalFiles?: number;
        currentTrack?: string;
        currentProviderTrackId?: string;
        currentTrackNum?: number;
        currentVolumeNum?: number;
        trackProgress?: number;
        trackStatus?: 'queued' | 'downloading' | 'completed' | 'error' | 'skipped';
        statusMessage?: string;
        state?: 'queued' | 'downloading' | 'completed' | 'failed' | 'paused' | 'importPending' | 'importing' | 'importFailed';
        speed?: string;
        eta?: string;
        size?: number;
        sizeleft?: number;
        tracks?: { title: string; trackNum?: number; volumeNum?: number; status: 'queued' | 'downloading' | 'completed' | 'error' | 'skipped'; providerTrackId?: string }[];
        outcome?: 'ok' | 'completedWithWarning';
        warningMessage?: string;
        primaryProvider?: string;
        fallbackProvider?: string;
        subphaseTick?: boolean;
    }, workerId?: string) {
        const currentJob = CommandQueueManager.get(commandId);
        const currentDownloadState = (currentJob?.payload?.downloadState as Record<string, unknown> | undefined) || {};

        let mergedTracks = state.tracks ?? currentDownloadState.tracks as any[];

        const catalogLen = Array.isArray(mergedTracks) ? mergedTracks.length : 0;
        const incomingTotal = typeof state.totalFiles === "number" && state.totalFiles > 0
            ? state.totalFiles
            : null;
        const providerCountsMatchCatalog = catalogLen > 0
            && incomingTotal != null
            && incomingTotal === catalogLen;

        if (mergedTracks && state.state === 'completed') {
            // Terminal post-import completion only.
            mergedTracks = mergedTracks.map((track: any) => ({
                ...track,
                status: track.status === 'error' || track.status === 'skipped' ? track.status : 'completed',
            }));
        } else if (mergedTracks) {
            mergedTracks = applyTrackProgress(mergedTracks, state);
        }

        // Downloaded rows are not imported rows. During import the organizer
        // reports its own file count and phase progress; deriving those from
        // completed downloads mixes two different stages after a list refresh.
        const phaseState = state.state ?? currentDownloadState.state;
        const isImportPhase = phaseState === 'importing' || phaseState === 'importPending' || phaseState === 'importFailed';
        const catalogProgress = isImportPhase ? null : deriveCatalogFileProgress(mergedTracks);
        const nextTotalFiles = catalogProgress?.totalFiles
            ?? state.totalFiles
            ?? currentDownloadState.totalFiles;
        const nextCurrentFileNum = catalogProgress?.currentFileNum
            ?? (isImportPhase || providerCountsMatchCatalog ? state.currentFileNum : undefined)
            ?? currentDownloadState.currentFileNum;
        // Catalog fraction owns album %, with optional in-file boost for the
        // active catalog row. Provider queue % is only trusted when counts match.
        // Explicit null means "unknown" — do not revive a prior fake percent.
        let nextProgress: number | null | undefined = state.progress !== undefined
            ? state.progress
            : (typeof currentDownloadState.progress === "number" || currentDownloadState.progress === null
                ? currentDownloadState.progress as number | null
                : undefined);
        if (catalogProgress && catalogProgress.totalFiles > 0) {
            if (providerCountsMatchCatalog && typeof state.progress === "number") {
                nextProgress = state.progress;
            } else {
                const base = catalogProgress.completed / catalogProgress.totalFiles;
                const trackFrac = typeof state.trackProgress === "number"
                    ? Math.min(1, Math.max(0, state.trackProgress / 100))
                    : 0;
                const inFlight = catalogProgress.currentFileNum > catalogProgress.completed
                    ? trackFrac / catalogProgress.totalFiles
                    : 0;
                nextProgress = Math.min(100, Math.round((base + inFlight) * 100));
            }
        }
        const effectiveWarningMessage = typeof state.warningMessage === "string"
            ? state.warningMessage
            : (typeof currentDownloadState.warningMessage === "string" ? currentDownloadState.warningMessage : undefined);
        const hasWarning = typeof effectiveWarningMessage === "string" && effectiveWarningMessage.trim().length > 0;
        const currentOutcome = currentDownloadState.outcome === "ok" || currentDownloadState.outcome === "completedWithWarning"
            ? currentDownloadState.outcome
            : undefined;

        const payloadPatch: Record<string, unknown> = {
            downloadState: {
                ...currentDownloadState,
                progress: nextProgress,
                currentFileNum: nextCurrentFileNum,
                totalFiles: nextTotalFiles,
                currentTrack: state.currentTrack ?? currentDownloadState.currentTrack,
                currentProviderTrackId: state.currentProviderTrackId ?? currentDownloadState.currentProviderTrackId,
                currentTrackNum: state.currentTrackNum ?? currentDownloadState.currentTrackNum,
                currentVolumeNum: state.currentVolumeNum ?? currentDownloadState.currentVolumeNum,
                trackProgress: state.trackProgress ?? currentDownloadState.trackProgress,
                trackStatus: state.trackStatus ?? currentDownloadState.trackStatus,
                statusMessage: state.statusMessage ?? currentDownloadState.statusMessage,
                state: state.state ?? currentDownloadState.state,
                speed: state.speed ?? currentDownloadState.speed,
                eta: state.eta ?? currentDownloadState.eta,
                size: state.size ?? currentDownloadState.size,
                sizeleft: state.sizeleft ?? currentDownloadState.sizeleft,
                tracks: mergedTracks,
                outcome: state.outcome ?? currentOutcome ?? (hasWarning ? "completedWithWarning" : undefined),
                warningMessage: effectiveWarningMessage,
                primaryProvider: state.primaryProvider ?? currentDownloadState.primaryProvider,
                fallbackProvider: state.fallbackProvider ?? currentDownloadState.fallbackProvider,
            },
        };

        const phase = state.state === 'importPending'
            ? 'waiting to import'
            : state.state === 'importing'
                ? 'importing'
                : state.state === 'downloading'
                    ? 'downloading'
                    : state.state;
        const progressChanged = nextProgress !== undefined
            && nextProgress !== currentJob?.progress;
        const phaseChanged = phase !== undefined
            && phase !== currentJob?.progress_phase;
        // A tag, lyric, or cover file keeps the same percent. The tick is still
        // progress: last_progress_at and the lease move, or a live phase looks frozen.
        const subphaseTick = state.subphaseTick === true;
        const positionChanged = subphaseTick
            || nextCurrentFileNum !== currentDownloadState.currentFileNum
            || nextTotalFiles !== currentDownloadState.totalFiles
            || state.trackStatus !== undefined
                && state.trackStatus !== currentDownloadState.trackStatus;
        const blockedReason = state.state === 'importPending'
            ? 'waiting on import slot'
            : state.state === 'downloading'
                ? null
                : state.state === 'importing'
                    ? null
                    : state.state === 'failed' || state.state === 'importFailed'
                        ? 'failed'
                        : undefined;

        return {
            currentJob,
            options: {
                progress: progressChanged ? nextProgress : undefined,
                payloadPatch,
                workerId,
                progressPhase: phaseChanged ? phase : undefined,
                progressCurrent: positionChanged
                    ? (typeof nextProgress === 'number' ? nextProgress : currentJob?.progress ?? 0)
                    : undefined,
                progressTotal: positionChanged ? 100 : undefined,
                blockedReason,
                renewHeartbeat: subphaseTick,
            },
        };
    }

    /** Unconditionally write download state to the database. */
    private writeDownloadState(
        commandId: number,
        state: Parameters<DownloadProcessor['buildDownloadStateUpdate']>[1],
        workerId?: string,
    ) {
        const { options } = this.buildDownloadStateUpdate(commandId, state, workerId);
        CommandQueueManager.updateState(commandId, options);
    }

    private tryWriteDownloadState(
        commandId: number,
        state: Parameters<DownloadProcessor['writeDownloadState']>[1],
        workerId?: string,
    ): boolean {
        // Compute reads, track merges, and SQL parameters outside the write gate so
        // the gated section is a single synchronous UPDATE and event listeners run
        // only after releasing the mutex.
        const { currentJob, options } = this.buildDownloadStateUpdate(commandId, state, workerId);
        const prepared = CommandQueueManager.prepareStateUpdate(commandId, options, currentJob);
        if (!prepared) return true;

        // Progress callbacks must never synchronously wait behind catalogue work.
        // Acquire atomically; checking whether the lock is free races other workers.
        if (!tryAcquireSqliteWriteMutex('download:progress')) return false;
        let changes = 0;
        let writeFailed = false;
        try {
            changes = CommandQueueManager.applyPreparedStateUpdate(prepared);
        } catch (error) {
            writeFailed = true;
            if (!isSqliteBusyError(error)) {
                throw error;
            }

            const now = Date.now();
            if (now - this.lastProgressBusyLogAt > 10_000) {
                this.lastProgressBusyLogAt = now;
                console.warn('[DOWNLOAD-PROCESSOR] Progress state write deferred because SQLite is busy');
            }
            return false;
        } finally {
            releaseSqliteWriteMutex({ suppressBudgetThrow: writeFailed });
        }

        CommandQueueManager.finalizeStateUpdate(commandId, changes);
        return true;
    }

    /** Start the periodic flush timer if not already running. */
    private ensureProgressFlushTimer(): void {
        if (this.progressFlushTimer) return;
        this.progressFlushTimer = setInterval(() => {
            this.flushProgressBuffer();
        }, PROGRESS_WRITE_INTERVAL_MS);
        this.progressFlushTimer.unref(); // Don't keep process alive just for this timer
    }

    /** Flush all buffered progress states to the database. */
    flushProgressBuffer(): void {
        if (this.progressBuffer.size === 0) {
            // Nothing left to flush — stop the timer.
            if (this.progressFlushTimer) {
                clearInterval(this.progressFlushTimer);
                this.progressFlushTimer = undefined;
            }
            return;
        }

        // better-sqlite3 can native-abort (v8::ToLocalChecked Empty MaybeLocal)
        // when stmt.run tries to throw SQLITE_BUSY while a worker holds a
        // multi-second write. Progress is lossy; skip this tick.
        if (isSqliteWriteMutexHeld()) {
            return;
        }

        for (const [commandId, entry] of Array.from(this.progressBuffer)) {
            if (this.tryWriteDownloadState(commandId, entry.state, entry.workerId)) {
                this.progressBuffer.delete(commandId);
            }
        }

        if (this.progressBuffer.size === 0 && this.progressFlushTimer) {
            clearInterval(this.progressFlushTimer);
            this.progressFlushTimer = undefined;
        }
    }

    /**
     * The DB is the source of truth for import handoffs. One indexed read per
     * scheduling pass. A write happens only when a missing handoff needs a new
     * owner (queued, null owner, or a dead lease). A live owner this worker
     * minted is put back in memory with no write and no extra attempt.
     */
    private reconcileImportHandoffs(rows: readonly ImportPendingHandoff[], now: Date): void {
        const present = new Set<number>([
            ...this.pendingImports.map((entry) => entry.commandId),
            ...this.activeImports.keys(),
            ...this.activeDownloads.keys(),
        ]);
        const missing = rows.filter((row) =>
            !present.has(row.id)
            && row.hasImportPayload
            && !row.executionStartedAt
        );
        if (missing.length === 0) return;

        const payloads = this.loadCommandPayloads(missing.map((row) => row.id));
        for (const row of missing) {
            const payload = payloads.get(row.id);
            if (!payload) continue;
            const workerId = this.resolveImportHandoffOwner(row, now);
            if (!workerId) continue;
            this.rememberImportHandoff(row, workerId, payload);
        }
    }

    private resolveImportHandoffOwner(row: ImportPendingHandoff, now: Date): string | null {
        const live = row.status === 'started' && !!row.workerId && this.leaseIsLive(row.leaseExpiresAt, now);
        if (live) {
            return this.ownsImportWorker(row.workerId) ? row.workerId : null;
        }
        return this.takeoverImportHandoff(row.id, row.workerId, now);
    }

    /** Compare-and-swap the owner. Attempt is not incremented. A second scheduler
     * loses the WHERE worker_id predicate and must not import. */
    private takeoverImportHandoff(id: number, previousWorkerId: string | null, now: Date): string | null {
        const workerId = this.makeAttemptOwner(id);
        const heartbeat = now.toISOString();
        const expires = new Date(now.getTime() + DOWNLOAD_LEASE_MS).toISOString();
        const result = db.prepare(`
            UPDATE commands
            SET status = 'started',
                worker_id = ?,
                heartbeat_at = ?,
                last_progress_at = ?,
                lease_expires_at = ?,
                started_at = COALESCE(started_at, ?),
                blocked_reason = COALESCE(blocked_reason, 'waiting on import slot'),
                progress_phase = CASE
                    WHEN progress_phase = 'importing' THEN 'waiting to import'
                    ELSE COALESCE(progress_phase, 'waiting to import')
                END,
                updated_at = ?
            WHERE id = ?
              AND status IN ('queued', 'started')
              AND worker_id IS ?
              AND json_valid(payload)
              AND json_extract(payload, '$.downloadState.state') = 'importPending'
              AND json_extract(payload, '$.downloadImportHandoff.executionStartedAt') IS NULL
              AND json_extract(payload, '$.downloadImportHandoff.importPayload') IS NOT NULL
              AND (
                status = 'queued'
                OR worker_id IS NULL
                OR lease_expires_at IS NULL
                OR julianday(lease_expires_at) <= julianday(?)
              )
        `).run(
            workerId,
            heartbeat,
            heartbeat,
            expires,
            heartbeat,
            heartbeat,
            id,
            previousWorkerId,
            heartbeat,
        );
        if (result.changes !== 1) return null;
        console.warn(`[DOWNLOAD-PROCESSOR] Re-adopted import handoff #${id} without a new attempt`);
        return workerId;
    }

    private loadCommandPayloads(ids: readonly number[]): Map<number, Record<string, any>> {
        const payloads = new Map<number, Record<string, any>>();
        if (ids.length === 0) return payloads;
        const rows = db.prepare(`
            SELECT id, payload FROM commands WHERE id IN ${SQL_JSON_LIST}
        `).all(jsonList(ids)) as Array<{ id: number; payload: string | null }>;
        for (const row of rows) {
            payloads.set(Number(row.id), parseCommandPayload(row.payload));
        }
        return payloads;
    }

    private rememberImportHandoff(row: ImportPendingHandoff, workerId: string, payload: Record<string, any>): void {
        if (this.pendingImports.some((entry) => entry.commandId === row.id) || this.activeImports.has(row.id)) return;
        const handoff = payload.downloadImportHandoff as DurableImportHandoff | undefined;
        if (!handoff?.importPayload || handoff.executionStartedAt) return;
        const type: DownloadJobType = row.name === CommandNames.DownloadVideo
            ? 'video'
            : row.name === CommandNames.DownloadAlbum
                ? 'album'
                : 'track';
        this.attemptOwners.set(row.id, workerId);
        this.pendingImports.push({
            commandId: row.id,
            providerId: String(
                handoff.importPayload.providerId
                || handoff.importPayload.provider
                || '',
            ),
            type,
            importPayload: handoff.importPayload,
            resolved: handoff.resolved || {
                title: String(payload.title || 'Unknown'),
                artist: String(payload.artist || 'Unknown'),
                cover: (payload.cover as string | null | undefined) ?? null,
            },
            workerId,
        });
        if (workerId !== row.workerId) {
            // takeoverImportHandoff already logged the owner change.
            return;
        }
        console.warn(`[DOWNLOAD-PROCESSOR] Re-adopted import handoff #${row.id} on attempt ${row.attempt}`);
    }

    private releaseStuckImportReservation(commandId: number, workerId: string): boolean {
        const result = db.prepare(`
            UPDATE commands
            SET progress_phase = 'waiting to import',
                blocked_reason = 'waiting on import slot'
            WHERE id = ?
              AND status = 'started'
              AND worker_id = ?
              AND progress_phase = 'importing'
              AND json_valid(payload)
              AND json_extract(payload, '$.downloadState.state') = 'importPending'
              AND json_extract(payload, '$.downloadImportHandoff.executionStartedAt') IS NULL
        `).run(commandId, workerId);
        return result.changes === 1;
    }

    /** 'drop' is only for a durable terminal row, an import that already started,
     * or a live owner that is not this worker. Replayable work stays queued. */
    private preparePendingImport(
        entry: DownloadProcessor['pendingImports'][number],
        now: Date,
    ): 'ready' | 'defer' | 'drop' {
        const command = CommandQueueManager.get(entry.commandId);
        if (!command || (command.status !== 'started' && command.status !== 'queued')) return 'drop';
        const payload = command.payload as Record<string, any>;
        const handoff = payload?.downloadImportHandoff as DurableImportHandoff | undefined;
        if (String(payload?.downloadState?.state || '') !== 'importPending' || !handoff?.importPayload || handoff.executionStartedAt) {
            return 'drop';
        }
        const dbOwner = command.worker_id ?? null;
        const live = command.status === 'started' && !!dbOwner && this.leaseIsLive(command.lease_expires_at, now);
        if (live) {
            if (!dbOwner || !this.ownsImportWorker(dbOwner)) return 'drop';
            entry.workerId = dbOwner;
            this.attemptOwners.set(entry.commandId, dbOwner);
            if (
                command.progress_phase === 'importing'
                && this.mintedAttemptOwners.has(dbOwner)
                && !this.activeImports.has(entry.commandId)
            ) {
                this.releaseStuckImportReservation(entry.commandId, dbOwner);
            }
            return 'ready';
        }
        const adopted = this.takeoverImportHandoff(entry.commandId, dbOwner, now);
        if (!adopted) {
            // The compare-and-swap lost, or the row changed between the read
            // and the update. A replayable handoff stays in memory. Dropping
            // it here is how a started import disappeared with no durable write.
            const latest = CommandQueueManager.get(entry.commandId);
            if (!latest || (latest.status !== 'started' && latest.status !== 'queued')) return 'drop';
            const latestPayload = latest.payload as Record<string, any>;
            const latestHandoff = latestPayload?.downloadImportHandoff as DurableImportHandoff | undefined;
            if (
                String(latestPayload?.downloadState?.state || '') !== 'importPending'
                || !latestHandoff?.importPayload
                || latestHandoff.executionStartedAt
            ) {
                return 'drop';
            }
            const latestOwner = latest.worker_id ?? null;
            const latestLive = latest.status === 'started'
                && !!latestOwner
                && this.leaseIsLive(latest.lease_expires_at, now);
            if (latestLive && latestOwner && this.ownsImportWorker(latestOwner)) {
                entry.workerId = latestOwner;
                this.attemptOwners.set(entry.commandId, latestOwner);
                return 'ready';
            }
            if (latestLive) return 'drop';
            return 'defer';
        }
        entry.workerId = adopted;
        entry.importPayload = handoff.importPayload;
        entry.resolved = handoff.resolved || entry.resolved;
        return 'ready';
    }

    private dispatchReadyImports(now: Date): void {
        const deferred: DownloadProcessor['pendingImports'] = [];
        const queued = this.pendingImports.splice(0, this.pendingImports.length);
        for (const entry of queued) {
            if (this.activeImports.size >= MAX_CONCURRENT_IMPORTS) {
                deferred.push(entry);
                continue;
            }
            if (this.activeImports.has(entry.commandId)) continue;
            const prepared = this.preparePendingImport(entry, now);
            if (prepared === 'drop') continue;
            if (prepared !== 'ready') {
                deferred.push(entry);
                continue;
            }
            // One refusal must not stop the handoff behind it. Disk admission
            // is global, but a single reserved or foreign head used to break
            // the loop and leave every later import unscheduled.
            if (!CommandQueueManager.claimImportForExecution(entry.commandId, entry.workerId, now)) {
                deferred.push(entry);
                continue;
            }
            try {
                this.dispatchImportPhase(entry);
            } catch (error) {
                console.error(`[DOWNLOAD-PROCESSOR] Failed to dispatch import #${entry.commandId}:`, error);
                this.releaseStuckImportReservation(entry.commandId, entry.workerId);
                deferred.push(entry);
                continue;
            }
            if (!this.activeImports.has(entry.commandId)) {
                this.releaseStuckImportReservation(entry.commandId, entry.workerId);
            }
        }
        const seen = new Set(this.pendingImports.map((entry) => entry.commandId));
        for (const entry of deferred) {
            if (seen.has(entry.commandId) || this.activeImports.has(entry.commandId)) continue;
            this.pendingImports.push(entry);
            seen.add(entry.commandId);
        }
    }

    private startImportAdmissionWatchdog(): void {
        if (this.importAdmissionWatchdog) return;
        this.importAdmissionWatchdog = setInterval(() => {
            try {
                this.runImportAdmissionWatchdog();
            } catch (error) {
                console.error('[DOWNLOAD-PROCESSOR] Import admission watchdog failed:', error);
            }
        }, IMPORT_ADMISSION_WATCHDOG_MS);
        this.importAdmissionWatchdog.unref();
    }

    /** Imports refused at their last attempt are tried again here. What
     * refused them, such as a rename in progress, may end without an event. */
    runImportAdmissionWatchdog(now: Date = new Date()): void {
        if (this.suspended || this.activeImports.size > 0) return;
        const stranded = listStrandedImportHandoffs(now);
        if (stranded.length === 0 && this.pendingImports.length === 0) return;
        const blocker = CommandQueueManager.importBlocker();
        if (stranded.length > 0 && !blocker?.running) {
            const ids = stranded.map((row) => `#${row.id}`).join(', ');
            console.error(
                `[DOWNLOAD-PROCESSOR] Completed downloads waiting with no import active: ${ids}. ${blocker?.reason ?? 'Trying again'}`,
            );
        }
        this.scheduleNext();
    }

    async initialize() {
        console.log('[DOWNLOAD-PROCESSOR] Initializing...');

        // A persisted operator choice wins over the startup default. Persist an
        // env-derived first-start pause so replacement workers and later API
        // restarts observe the same authoritative state.
        const pauseState = getDownloadQueueControlState();
        this.isPaused = pauseState.isPaused;
        if (!pauseState.persisted && this.isPaused) {
            await setDownloadQueuePaused(true);
        }

        this.startHeartbeatLoop();
        this.startImportAdmissionWatchdog();

        // Initialize download backends with current settings
        try {
            await streamingProviderManager.syncProviderCredentials();
            await streamingProviderManager.syncProviderSettings();
            console.log('[DOWNLOAD-PROCESSOR] Download backend settings initialized');
        } catch (error) {
            console.warn('[DOWNLOAD-PROCESSOR] Could not initialize download backend settings:', error);
            // Continue anyway - settings might already be configured
        }

        if (!this.queueEventsSubscribed) {
            appEvents.on(AppEvent.COMMAND_ADDED, (event: CommandEventPayload) => {
                if (DOWNLOAD_OR_IMPORT_COMMAND_NAMES.includes(event.type as (typeof DOWNLOAD_OR_IMPORT_COMMAND_NAMES)[number])) {
                    this.scheduleNext();
                }
            });
            appEvents.on(AppEvent.QUEUE_CLEARED, () => this.scheduleNext());
            appEvents.on(AppEvent.COMMAND_UPDATED, (event: CommandEventPayload) => {
                // A checkpointed maintenance command also releases disk
                // admission. Wake pending imports before its next work unit.
                if (event.status === 'queued' || event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled') this.scheduleNext();
            });
            appEvents.on(AppEvent.PROVIDER_AUTH_CHANGED, (event) => {
                if (event.status === "ok") this.scheduleNext();
            });
            this.queueEventsSubscribed = true;
        }

        startDeezerAuthProbeLoop();
        startAppleWrapperHoldProbeLoop();
        startYouTubeBotCheckReleaseLoop();

        // The download queue is event-driven, not polled: it runs on app
        // startup, when items are added, and when the previous item finishes.
        await this.processQueue();
    }

    async processQueue(restartAdmission = true): Promise<void> {
        if (this.suspended) return;
        if (this.queueProcessingPromise) {
            this.queuePendingRestart = this.queuePendingRestart === true || restartAdmission;
            return this.queueProcessingPromise;
        }
        const run = (async () => {
            let nextRestart: boolean | null = restartAdmission;
            while (nextRestart !== null) {
                const currentRestart = nextRestart;
                nextRestart = null;
                if (this.suspended) break;
                await this.probeDeezerQueueAuth();
                if (currentRestart) {
                    this.admissionCursor = null;
                    this.admissionEpoch++;
                }
                await this.scheduleQueueChunked();
                this.armRetryWake();
                if (this.queuePendingRestart !== null) {
                    nextRestart = this.queuePendingRestart;
                    this.queuePendingRestart = null;
                }
            }
        })();
        this.queueProcessingPromise = run;
        try {
            await run;
        } finally {
            if (this.queueProcessingPromise === run) {
                this.queueProcessingPromise = null;
            }
        }
    }

    /**
     * Read and decide queue admission outside the SQLite write gate, then
     * commit only the required mutations in short, bounded write chunks.
     */
    /**
     * Pause/suspend may land while admission awaits a write gate. Stop admitting
     * and hand claimed-but-unstarted rows back to the wait queue, as the paused
     * branch at the top of admission does.
     */
    private async stopAdmissionIfHalted(): Promise<boolean> {
        if (!this.isPaused && !this.suspended) return false;
        this.admissionCursor = null;
        if (DownloadWaitQueue.hasUnstartedClaims()) {
            await withSqliteWriteGate(() => {
                DownloadWaitQueue.releaseUnstartedClaims();
            }, 'download:release-unstarted');
        }
        return true;
    }

    private async scheduleQueueChunked(): Promise<void> {
        if (process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') {
            return;
        }

        const now = new Date();
        const importHandoffs = listImportPendingHandoffs();
        if (importHandoffs.length > 0 || this.pendingImports.length > 0) {
            await withSqliteWriteGate(() => {
                this.reconcileImportHandoffs(importHandoffs, now);
                this.dispatchReadyImports(now);
            }, 'download:schedule-imports');
        }

        if (this.isPaused) {
            this.admissionCursor = null;
            if (DownloadWaitQueue.hasUnstartedClaims()) {
                await withSqliteWriteGate(() => {
                    DownloadWaitQueue.releaseUnstartedClaims();
                }, 'download:release-unstarted');
            }
            return;
        }

        const hasOrphans = DownloadWaitQueue.hasOrphanClaims();
        const hasUnclaimed = DownloadWaitQueue.hasUnclaimedDownloadCommands();
        if (hasOrphans || hasUnclaimed) {
            await withSqliteWriteGate(() => {
                if (hasOrphans) DownloadWaitQueue.recoverOrphanClaims();
                if (hasUnclaimed) DownloadWaitQueue.dropUnclaimedDownloadCommands();
            }, 'download:cleanup-orphans');
            if (await this.stopAdmissionIfHalted()) return;
        }

        if (importHandoffs.length >= MAX_PENDING_IMPORTS) return;
        if (this.admissionVerificationRunning) return;

        const shortage = await freeSpaceShortage();
        if (shortage && !this.spaceShortage) console.warn(`[DOWNLOAD-PROCESSOR] Downloads wait for disk space: ${shortage}`);
        this.spaceShortage = shortage;
        if (shortage || await this.stopAdmissionIfHalted()) return;

        for (;;) {
            const fullProviders = new Set(providersNeedingReauth().map((provider) => provider.toLowerCase()));
            const running = new Map<string, number>();
            for (const entry of this.activeDownloads.values()) {
                const provider = entry.provider.toLowerCase();
                const count = (running.get(provider) ?? 0) + 1;
                running.set(provider, count);
                if (count >= downloadBackendRegistry.maxConcurrentDownloads(provider)) fullProviders.add(provider);
            }

            const candidates = CommandQueueManager.getTopPendingJobsByTypes(DOWNLOAD_COMMAND_NAMES, 20);
            let job = candidates.find((candidate) => {
                // A stopped attempt can be queued again before it has let go of its slot.
                if (this.activeDownloads.has(candidate.id)) return false;
                if (fullProviders.has(this.resolvePayloadProvider(candidate.payload as DownloadCommand).toLowerCase())) {
                    return false;
                }
                return DownloadWaitQueue.getByCommandId(candidate.id) != null;
            });

            if (!job) {
                const plan = DownloadWaitQueue.planNextPage(fullProviders, this.admissionCursor);
                this.admissionCursor = plan.nextCursor;

                if (plan.obsoleteWaits.length > 0) {
                    let retired = 0;
                    await runGatedChunkedWrite(
                        plan.obsoleteWaits,
                        (obsolete) => {
                            if (DownloadWaitQueue.retireObsoleteWait(obsolete.wait)) retired += 1;
                        },
                        25,
                        'download:retire-obsolete',
                    );
                    if (retired > 0) DownloadWaitQueue.notifyQueueChanged();
                    if (await this.stopAdmissionIfHalted()) return;
                }

                if (plan.reasonUpdates.length > 0) {
                    await runGatedChunkedWrite(
                        plan.reasonUpdates,
                        (update) => { DownloadWaitQueue.applyAdmissionReasonUpdate(update.wait, update.reason); },
                        25,
                        'download:admission-reasons',
                    );
                    if (await this.stopAdmissionIfHalted()) return;
                }

                for (const satisfied of plan.satisfiedWaits) {
                    const committed = await withSqliteWriteGate(
                        () => DownloadWaitQueue.commitSatisfiedWait(satisfied),
                        'download:admission-satisfied',
                    );
                    if (committed) {
                        DownloadWaitQueue.notifyQueueChanged();
                    } else {
                        this.scheduleNext(false);
                    }
                    if (await this.stopAdmissionIfHalted()) return;
                }

                if (plan.winner) {
                    const winner = plan.winner;
                    const claimed = await withSqliteWriteGate(
                        () => DownloadWaitQueue.commitPlannedClaim(winner),
                        'download:claim',
                    );
                    if (await this.stopAdmissionIfHalted()) return;
                    if (claimed) {
                        job = CommandQueueManager.get(claimed.commandId) ?? undefined;
                    } else {
                        this.scheduleNext(false);
                    }
                } else if (plan.verificationWait) {
                    this.admissionVerificationRunning = true;
                    const wait = plan.verificationWait;
                    const epoch = this.admissionEpoch;
                    setImmediate(() => { void this.verifyWaitingFiles(wait.id, epoch, plan.nextCursor); });
                } else if (plan.nextCursor) {
                    this.scheduleNext(false);
                }
            }

            if (!job) {
                if (candidates.length > 0) {
                    this.logBusy();
                }
                break;
            }

            // Synchronous re-check: no await between here and dispatch.
            if (this.isPaused || this.suspended) {
                await this.stopAdmissionIfHalted();
                return;
            }
            void this.dispatchDownloadPhase(job);
        }
    }

    /** One indexed read. The Deezer network probe runs only when a wait row exists and the last probe is stale. */
    private async probeDeezerQueueAuth(): Promise<void> {
        try {
            const waiting = db.prepare(`
                SELECT 1 AS present FROM DownloadQueue
                WHERE command_id IS NULL AND lower(COALESCE(provider, '')) = 'deezer'
                LIMIT 1
            `).get();
            if (!waiting) return;
            await probeDeezerBeforeDownloadBatch();
        } catch (error) {
            console.error("[DOWNLOAD-PROCESSOR] Deezer auth probe failed:", error instanceof Error ? error.message : "unknown");
        }
    }

    private importBackpressureReached(): boolean {
        return listImportPendingHandoffs().length >= MAX_PENDING_IMPORTS;
    }

    private async verifyWaitingFiles(waitId:number, epoch:number, cursor:QueueRankRow|null):Promise<void> {
        try {
            const wait = DownloadWaitQueue.get(waitId);
            if (!wait || wait.command_id != null || wait.plan_id == null) return;
            const plan = evaluateWaitingAcquisitionPlan(db,wait.plan_id,wait.payload,wait.provider);
            if (plan.status !== 'ready') return;
            await withVerifiedAcquisitionFiles(db,plan.planId,wait.track_ids,async (verified,snapshotCurrent) => {
                await withSqliteWriteGate(() => {
                    if (this.suspended || this.isPaused || this.importBackpressureReached() || !snapshotCurrent()) return;
                    const current = DownloadWaitQueue.get(waitId);
                    if (!current || current.command_id != null || JSON.stringify(current.payload) !== JSON.stringify(wait.payload)
                        || JSON.stringify(current.track_ids) !== JSON.stringify(wait.track_ids)) return;
                    const currentPlan = evaluateWaitingAcquisitionPlan(db,current.plan_id ?? -1,current.payload,current.provider);
                    if (currentPlan.status !== 'ready' || currentPlan.planId !== plan.planId) return;
                    DownloadWaitQueue.claim(waitId,verified);
                },'download:verified-file-admission');
            });
        } catch (error) {
            console.warn('[DOWNLOAD-PROCESSOR] Imported files could not be verified:', error);
        } finally {
            this.admissionVerificationRunning = false;
            if (epoch === this.admissionEpoch) this.admissionCursor = cursor;
            this.scheduleNext(epoch !== this.admissionEpoch);
        }
    }

    /**
     * Run one download job to completion in its own slot. Registers the slot in
     * `activeDownloads` synchronously (before the first await) so concurrent
     * scheduling treats the provider as busy, then runs the download and — on
     * success — queues the import phase. Always frees the slot and re-schedules
     * the queue in `finally`.
     */
    private async dispatchDownloadPhase(job: CommandModel): Promise<void> {
        // Check retry limit - if job has exceeded max attempts, fail permanently
        if (job.attempts >= MAX_RETRY_ATTEMPTS) {
            console.warn(`[DOWNLOAD-PROCESSOR] Job #${job.id} exceeded max retries (${job.attempts}/${MAX_RETRY_ATTEMPTS}), marking as permanently failed`);
            CommandQueueManager.fail(job.id, `Exceeded maximum retry attempts (${MAX_RETRY_ATTEMPTS})`);
            // Continue to next job without recursive await chains.
            this.scheduleNext();
            return;
        }

        let providerId = String(
            (job.payload as DownloadCommand | undefined)?.providerId
            || job.payload?.providerId
            || job.ref_id
            || '',
        );
        const type: DownloadJobType = job.name === CommandNames.DownloadVideo
            ? 'video'
            : job.name === CommandNames.DownloadAlbum
                ? 'album'
                : 'track';

        // Validate providerId before processing
        if (!providerId || providerId === 'undefined' || providerId === 'null') {
            console.warn(`[DOWNLOAD-PROCESSOR] Skipping job #${job.id} with invalid providerId: ${providerId}`);
            CommandQueueManager.fail(job.id, `Invalid providerId - cannot download`);
            // Process next item
            this.scheduleNext();
            return;
        }
        let payload = job.payload as DownloadOrImportCommand;

        if (type !== 'video' && payload.libraryId != null) {
            const libraryId = Number(payload.libraryId);
            const target = resolveEnabledAudioLibraryTarget(db, libraryId);
            const requestedSlot = String(payload.slot || 'stereo');
            if (!target || target.slot !== requestedSlot) {
                const reason = !target
                    ? `target library ${libraryId} is disabled or is not an audio library`
                    : `target library ${libraryId} now uses the ${target.slot} slot instead of ${requestedSlot}`;
                console.warn(`[DOWNLOAD-PROCESSOR] Cancelling stale job #${job.id}: ${reason}`);
                CommandQueueManager.cancel(job.id);
                DownloadWaitQueue.removeByCommandId(job.id);
                this.scheduleNext();
                return;
            }
        }

        console.log(`[DOWNLOAD-PROCESSOR] Processing Job #${job.id}: ${job.name} (ref: ${providerId})`);
        const processingAt = Date.now();

        const claimedJob = this.claimDownloadJob(job);
        if (!claimedJob) {
            console.log(`[DOWNLOAD-PROCESSOR] Job #${job.id} is no longer pending; skipping dispatch.`);
            this.scheduleNext();
            return;
        }
        job = claimedJob;
        const workerId = claimedJob.worker_id!;

        // Claim the download slot synchronously so the scheduling loop sees this
        // provider as busy before it picks the next job.
        const entry: ActiveDownload = {
            provider: this.resolvePayloadProvider(payload as DownloadCommand),
            type,
            providerId,
            workerId,
            abortController: new AbortController(),
            downloadPath: undefined,
            cancelRequested: false,
            timer: new PhaseTimer(),
        };
        this.activeDownloads.set(job.id, entry);
        console.log(`[DOWNLOAD-PROCESSOR] Download ${this.activeDownloads.size} at once, for command #${job.id} (${entry.provider})`);
        const slotDelayMs = Date.now() - processingAt;
        if (slotDelayMs >= SLOW_SQLITE_WRITE_WAIT_MS) {
            console.warn(`[DOWNLOAD-PROCESSOR] Command #${job.id} reached its download slot ${slotDelayMs}ms after Processing Job; ${describeSqliteWriter()}`);
        }

        // Video references dedupe across providers, so payloads (including
        // retried ones persisted before an offer existed) may carry a canonical
        // Recordings id instead of a provider catalog id. Resolve to the
        // preferred provider's VIDEO offer before seeding or downloading.
        if (type === 'video') {
            const payloadProvider = (payload as any)?.streamingSource || (payload as any)?.provider || null;
            if (!isKnownProviderVideoOffer(payloadProvider, providerId)) {
                const offer = resolvePreferredVideoOffer(providerId);
                if (offer) {
                    console.log(`[DOWNLOAD-PROCESSOR] Resolved video reference ${providerId} to ${offer.provider} offer ${offer.providerId}`);
                    providerId = offer.providerId;
                    payload = {
                        ...((payload as DownloadCommand) || {}),
                        provider: offer.provider,
                        streamingSource: offer.provider,
                        providerId: offer.providerId,
                    } as unknown as DownloadOrImportCommand;
                    entry.provider = offer.provider;
                    entry.providerId = providerId;
                }
            }
        }

        let resolved = {
            title: payload?.title || 'Unknown',
            artist: payload?.artist || 'Unknown',
            cover: payload?.cover ?? null,
        };

        try {
            this.persistDownloadState(job.id, {
                progress: 0,
                state: 'queued',
                statusMessage: 'Preparing metadata...',
            });

            await this.ensureMetadataReady(providerId, type, payload as DownloadCommand);

            resolved = this.resolveDownloadMetadata(providerId, type, payload);
            const resolvedQuality = this.resolveDownloadQuality(providerId, type, payload);
            payload = {
                ...((payload as DownloadCommand) || {}),
                title: resolved.title,
                artist: resolved.artist,
                cover: resolved.cover,
                quality: payload.quality ?? resolvedQuality,
            };
            job.payload = payload as DownloadCommand;

            this.persistDownloadState(job.id, {
                progress: 0,
                state: 'downloading',
                statusMessage: 'Starting download...',
            });
            downloadEvents.emitStarted(job.id, {
                providerId,
                type,
                quality: payload.quality ?? null,
                title: resolved.title,
                artist: resolved.artist,
                cover: resolved.cover,
            });

            // Initialize the tracklist for UI indicators from the canonical
            // MusicBrainz release. Provider rows are still used for the hard
            // provider track id, but display text must stay catalog-native.
            // Catalog-anchored enqueue may already have seeded downloadState.tracks
            // (with completed markers for partial libraries) — prefer that.
            const seededTracks = Array.isArray((payload as DownloadAlbumCommand).downloadState?.tracks)
                ? (payload as DownloadAlbumCommand).downloadState!.tracks
                : undefined;
            let initialTracks: DownloadTrackStateEntry[] | undefined = seededTracks;
            try {
                if (!initialTracks?.length) {
                    if (type === 'track' || type === 'video') {
                        initialTracks = [{ title: resolved.title, status: 'queued', providerTrackId: providerId }];
                    } else if (type === 'album') {
                        if (payload.releaseGroupMbid) {
                            const albumTracks = AlbumQueryService.getAlbumTracks(payload.releaseGroupMbid);
                            initialTracks = albumTracks.map(t => ({
                                title: formatDisambiguatedTitle(t.title, t.version, 'Unknown Track'),
                                trackNum: t.track_number,
                                volumeNum: t.volume_number || undefined,
                                status: 'queued' as const,
                                providerTrackId: t.preview_provider_track_id ?? undefined,
                                canonicalTrackMbid: t.musicbrainz_track_id || t.id,
                                canonicalRecordingMbid: t.musicbrainz_recording_id,
                            }));
                        }

                        if (!initialTracks?.length) {
                            // Catalog-first: order/number via Tracks on the canonical release
                            // when known, never via match_evidence disc/track numbers (native
                            // provider-album layout).
                            const fallbackReleaseMbid = String((payload as DownloadAlbumCommand).releaseMbid || '').trim() || null;
                            const providerRows = listProviderAlbumFallbackTracks(db, {
                                provider: this.resolvePayloadProvider(payload),
                                providerAlbumId: String(providerId),
                                releaseMbid: fallbackReleaseMbid,
                            });

                            initialTracks = providerRows.map((row) => ({
                                title: formatTrackDisplayTitle(row.title, row.canonical_disambiguation, row.version),
                                trackNum: row.track_number ?? undefined,
                                volumeNum: row.volume_number || undefined,
                                status: 'queued' as const,
                                providerTrackId: row.provider_id,
                            }));
                        }
                    }
                }
            } catch (error) {
                console.warn(`[DOWNLOAD-PROCESSOR] Failed to fetch initial tracks for job #${job.id}:`, error);
            }

            if (initialTracks && initialTracks.length > 0) {
                this.persistDownloadState(job.id, {
                    tracks: initialTracks,
                    currentFileNum: initialTracks.filter((track) => track.status === 'completed' || track.status === 'skipped').length,
                    totalFiles: initialTracks.length,
                });
            }

            await this.downloadItem(job.id, providerId, type, payload, entry);

            if (entry.cancelRequested || entry.abortController.signal.aborted) {
                throw new Error("Download cancelled");
            }

            // Check if the item-specific download path has any media files before attempting organization.
            // tiddl may skip all items (already downloaded or unavailable) and exit successfully
            // without producing any new files.
            if (!await this.hasDownloadedMediaFiles(entry.downloadPath)) {
                // The downloader exited 0 but downloaded nothing.
                // Check if content already exists in library — if so, treat as already-imported.
                if (type === 'album') {
                    const row = this.getCanonicalAlbumDownloadProgress(providerId, payload as DownloadCommand);
                    const bufferedDownloadState = this.progressBuffer.get(job.id)?.state as DownloadStatePayload | undefined;
                    const currentDownloadState = {
                        ...((CommandQueueManager.get(job.id)?.payload?.downloadState as DownloadStatePayload | undefined) ?? {}),
                        ...(bufferedDownloadState ?? {}),
                    };
                    const trackList = Array.isArray(currentDownloadState.tracks) ? currentDownloadState.tracks : [];
                    const inLibraryCount = trackList.filter((t) => t.status === "completed" || t.status === "skipped").length;
                    const unavailableCount = trackList.filter((t) => t.status === "error").length;
                    const doneCount = Math.max(inLibraryCount, row?.done ?? 0);
                    const totalCount = Math.max(trackList.length, row?.total ?? 0);
                    const coveredWithUnavailable = totalCount > 0
                        && doneCount > 0
                        && (doneCount + unavailableCount >= totalCount)
                        && unavailableCount > 0;

                    if (payload?.reason !== 'upgrade' && totalCount > 0 && (doneCount >= totalCount || coveredWithUnavailable)) {
                        const pct = Math.round(doneCount / totalCount * 100);
                        if (coveredWithUnavailable) {
                            console.log(
                                `[DOWNLOAD-PROCESSOR] Download workspace empty but album ${providerId} already has ${doneCount}/${totalCount} tracks in library (${pct}%) and remaining ${unavailableCount} unavailable track(s). ` +
                                `Treating as complete with warning.`
                            );
                        } else {
                            console.log(
                                `[DOWNLOAD-PROCESSOR] Download workspace empty but album ${providerId} already has ${doneCount}/${totalCount} tracks downloaded (${pct}%). ` +
                                `Treating as complete.`
                            );
                        }

                        const completed = await this.completeAttempt(job.id, workerId);
                        if (!completed) return;
                        const { waitJobId } = completed;
                        this.clearAttempt(job.id, workerId);
                        await this.cleanupDownloadSourcePath(entry.downloadPath);

                        downloadEvents.emitCompleted(job.id, {
                            providerId, type,
                            quality: payload.quality ?? null,
                            title: resolved.title,
                            artist: resolved.artist,
                            cover: resolved.cover,
                        }, waitJobId);

                        return;
                    }
                } else if (type === 'track' || type === 'video') {
                    const alreadyDownloaded = this.isCanonicalProviderItemDownloaded(providerId, type, payload as DownloadCommand);

                    if (payload?.reason !== 'upgrade' && alreadyDownloaded) {
                        console.log(`[DOWNLOAD-PROCESSOR] Download workspace empty but ${type} ${providerId} is already downloaded — marking job as complete.`);
                        const completed = await this.completeAttempt(job.id, workerId);
                        if (!completed) return;
                        const { waitJobId } = completed;
                        this.clearAttempt(job.id, workerId);
                        await this.cleanupDownloadSourcePath(entry.downloadPath);

                        downloadEvents.emitCompleted(job.id, {
                            providerId, type,
                            quality: payload.quality ?? null,
                            title: resolved.title,
                            artist: resolved.artist,
                            cover: resolved.cover,
                        }, waitJobId);

                        return;
                    }
                }

                // Nothing in library either — something is genuinely wrong
                throw new Error(
                    `${formatProviderLabel(this.resolvePayloadProvider(payload))} delivered no files for this ${type} (${providerId}).`
                );
            }

            const bufferedDownloadState = this.progressBuffer.get(job.id)?.state as DownloadStatePayload | undefined;
            const completedDownloadState = {
                ...((CommandQueueManager.get(job.id)?.payload?.downloadState as DownloadStatePayload | undefined) ?? {}),
                ...(bufferedDownloadState ?? {}),
            };
            const importTracks = resetTracksForImportState(completedDownloadState.tracks ?? initialTracks);

            // Re-read the live queue payload so hybrid trackOffers fallbacks that
            // patched providerTrackIds during download are what organize matches
            // (basename = tip id). The in-memory `payload` can still hold the
            // pre-fallback tip list.
            const liveQueuePayload = CommandQueueManager.get(job.id)?.payload as DownloadAlbumCommand | undefined;
            const resolvedTrackOffers = Array.isArray(liveQueuePayload?.trackOffers)
              ? liveQueuePayload.trackOffers
              : (payload as DownloadAlbumCommand).trackOffers;

            // Download finished — transition THIS command into its import phase.
            // The command stays 'started' (one queue entity spans download →
            // import, Lidarr TrackedDownload-style); it moves to History only when
            // the import completes/fails. No separate ImportDownload row, so the UI
            // shows one row advancing by state instead of a download row vanishing
            // and an import row appearing.
            const warningMsg = completedDownloadState.warningMessage?.trim();
            const downloadOutcome = completedDownloadState.outcome || (warningMsg ? "completedWithWarning" : undefined);
            const importPayload: ImportDownloadCommand = {
                // Source the provider identity from the offer that actually
                // produced the files on disk. On a cross-provider fallback,
                // downloadItem() updates entry.provider/entry.providerId to the
                // used offer (and entry.downloadPath already points at its job
                // folder); the primary payload.provider/providerId are stale, so
                // using them made the organizer scope to the wrong provider's
                // track ids and match zero files (e.g. Deezer ids vs YouTube
                // file basenames). entry.* default to the payload values when no
                // fallback occurred, so this is safe for every download path.
                provider: entry.provider || payload.provider,
                providerId: entry.providerId || payload.providerId || providerId,
                releaseGroupMbid: payload.releaseGroupMbid,
                releaseMbid: payload.releaseMbid,
                canonicalTrackMbid: payload.canonicalTrackMbid,
                canonicalRecordingMbid: payload.canonicalRecordingMbid,
                slot: payload.slot,
                trackNumber: payload.trackNumber ?? null,
                volumeNumber: payload.volumeNumber ?? null,
                trackOffers: resolvedTrackOffers,
                acquisitionMode: (payload as DownloadAlbumCommand).acquisitionMode,
                type,
                path: entry.downloadPath,
                quality: payload.quality ?? null,
                qualityProfile: payload.qualityProfile,
                libraryId: payload.libraryId,
                acquisitionPlanId: payload.acquisitionPlanId,
                title: payload.title,
                artist: payload.artist,
                artists: payload.artists,
                artistId: payload.artistId,
                artist_id: payload.artist_id,
                albumId: payload.albumId,
                album_id: payload.album_id,
                albumTitle: payload.albumTitle,
                album_title: payload.album_title,
                cover: payload.cover,
                url: payload.url,
                resolved,
                downloadState: {
                    outcome: downloadOutcome,
                    warningMessage: completedDownloadState.warningMessage,
                    primaryProvider: completedDownloadState.primaryProvider,
                    fallbackProvider: completedDownloadState.fallbackProvider,
                },
            } as ImportDownloadCommand;

            const handoff: DurableImportHandoff = {
                readyAt: new Date().toISOString(),
                importPayload,
                resolved,
                executionStartedAt: null,
            };
            await withSqliteWriteGate(() => {
                db.transaction(() => {
                    if (!CommandQueueManager.updateState(job.id, {
                        workerId,
                        payloadPatch: { downloadImportHandoff: handoff, phaseTimings: entry.timer.finish() } as any,
                        progressPhase: 'waiting to import',
                        blockedReason: 'waiting on import slot',
                    })) {
                        throw new Error('Download attempt lost durable ownership before import handoff');
                    }

                    this.persistDownloadState(job.id, {
                        state: 'importPending',
                        statusMessage: downloadOutcome === 'completedWithWarning' && warningMsg
                            ? warningMsg
                            : 'Waiting to import',
                        tracks: importTracks,
                        totalFiles: completedDownloadState.totalFiles,
                        outcome: downloadOutcome,
                        warningMessage: completedDownloadState.warningMessage,
                        primaryProvider: completedDownloadState.primaryProvider,
                        fallbackProvider: completedDownloadState.fallbackProvider,
                    }, workerId);
                })();
                // Ownership of the workspace passes to the durable import
                // handoff. Clear the slot pointer immediately so an exception
                // before pendingImports.push cannot delete its files.
                entry.downloadPath = undefined;
            }, 'download:import-handoff');

            // SSE so the queue UI can leave "Downloading" immediately instead of
            // waiting for the import slot to start (which can be near-instant and
            // look like a flicker, or leave a stale "completed" download state).
            downloadEvents.emitProgress(job.id, {
                providerId,
                type,
                quality: payload.quality ?? null,
                title: resolved.title,
                artist: resolved.artist,
                cover: resolved.cover,
                progress: completedDownloadState.progress ?? 100,
                currentFileNum: 0,
                totalFiles: completedDownloadState.totalFiles ?? importTracks?.length,
                statusMessage: 'Waiting to import',
                state: 'importPending',
                tracks: importTracks,
            });

            this.pendingImports.push({
                commandId: job.id,
                providerId,
                type,
                importPayload,
                resolved,
                workerId,
            });

            console.log(`[DOWNLOAD-PROCESSOR] Downloaded ${type} ${providerId} — queued import phase for command #${job.id}`);
        } catch (error: any) {
            const authError = asProviderAuthError(entry.provider, error);
            if (authError && !entry.cancelRequested) {
                console.warn(`[DOWNLOAD-PROCESSOR] Holding job #${job.id}: ${authError.message}`);
                try {
                    await recordProviderAuthFailure(authError.provider, authError.message);
                } catch (recordError) {
                    console.error("[DOWNLOAD-PROCESSOR] Failed to record provider auth:", recordError instanceof Error ? recordError.message : "unknown");
                }
                await withSqliteWriteGate(() => {
                    DownloadWaitQueue.releaseForAuthHold(job.id);
                }, "download:auth-hold");
                await this.cleanupDownloadSourcePath(entry.downloadPath);
            } else if (error instanceof AcquisitionPlanInUseError
                && !isAcquisitionPlanOwnedByCommand(db, error.planId, job.id)) {
                console.warn(`[DOWNLOAD-PROCESSOR] Deferring job #${job.id}: ${error.message}`);
                await withSqliteWriteGate(() => CommandQueueManager.continueOwnedCommand(job.id, workerId, {},
                    { blockedReason: error.message, progressPhase: "waiting for download or import", retryDelayMs: 60_000 }), 'download:plan-deferral');
                this.clearAttempt(job.id, workerId);
            } else if (entry.cancelRequested && this.isPaused) {
                const current = CommandQueueManager.get(job.id);
                if (current?.status === 'started' && current.worker_id === workerId) {
                    console.log(`[DOWNLOAD-PROCESSOR] Download job #${job.id} interrupted by pause; returning to queue`);
                    await withSqliteWriteGate(() => CommandQueueManager.requeuePausedDownload(job.id, workerId), 'download:pause');
                    this.clearAttempt(job.id, workerId);
                } else {
                    console.log(`[DOWNLOAD-PROCESSOR] Download job #${job.id} interrupted by pause; keeping status=${current?.status ?? 'unknown'}`);
                }
            } else if (entry.cancelRequested && !this.isPaused) {
                console.log(`[DOWNLOAD-PROCESSOR] Download job #${job.id} cancelled; cleaning up staging workspace`);
                this.clearAttempt(job.id, workerId);
                this.explicitlyCancelledDownloads.delete(job.id);
                await this.cleanupDownloadSourcePath(entry.downloadPath);
            } else {
                console.error(`[DOWNLOAD-PROCESSOR] Failed to download job #${job.id}:`, error);
                const currentJob = CommandQueueManager.get(job.id);
                const failed = await this.failAttempt(job.id, error?.message || 'Unknown download error', {
                    progress: currentJob?.progress ?? job.progress,
                    state: 'failed',
                    statusMessage: error?.message || 'Unknown download error',
                }, workerId);
                if (!failed) {
                    console.warn(`[DOWNLOAD-PROCESSOR] Ignoring late download failure for retired attempt ${workerId} on command #${job.id}`);
                    return;
                }
                this.clearAttempt(job.id, workerId);

                // Emit failed event
                downloadEvents.emitFailed(job.id, {
                    providerId,
                    type,
                    quality: payload.quality ?? null,
                    title: resolved.title,
                    artist: resolved.artist,
                    cover: resolved.cover,
                    error: error?.message || 'Unknown download error',
                }, DownloadWaitQueue.getIdByCommandId(job.id));
            }

            // Keep the workspace across retries so the downloader resumes and
            // skips already-completed items; permanently failed or explicitly
            // cancelled jobs get their workspace cleaned (incl. empty video trees).
            const jobAttempts = CommandQueueManager.get(job.id)?.attempts ?? job.attempts;
            const cancelled = entry.cancelRequested
                && !this.isPaused
                && this.explicitlyCancelledDownloads.has(job.id);
            if (cancelled || jobAttempts >= MAX_RETRY_ATTEMPTS) {
                await this.cleanupDownloadSourcePath(entry.downloadPath);
            }
        } finally {
            this.activeDownloads.delete(job.id);

            // A download slot freed up — check for more pending downloads/imports.
            this.scheduleNext();
        }
    }

    private async prepareProviderForDownload(providerId: string, downloadPath?: string): Promise<void> {
        try {
            const provider = streamingProviderManager.getStreamingProvider(providerId);
            // The TIDAL backend owns credential/settings synchronization per request.
            if (provider && providerId !== 'tidal') {
                if (provider.getAuthStatus) {
                    await provider.getAuthStatus().catch((err: unknown) => {
                        console.warn(`[DOWNLOAD-PROCESSOR] Non-fatal auth check warning for ${providerId}:`, err);
                    });
                }
                if (provider.syncCredentials) {
                    await provider.syncCredentials();
                }
                if (provider.syncSettings) {
                    await provider.syncSettings(downloadPath);
                }
            }
        } catch (err) {
            console.warn(`[DOWNLOAD-PROCESSOR] Provider preparation warning for ${providerId}:`, err);
        }
    }

    private async downloadItem(
        commandId: number,
        id: string,
        type: DownloadJobType,
        payload: DownloadCommand,
        entry: ActiveDownload,
    ): Promise<void> {
        const albumPayload = payload as DownloadAlbumCommand;
        const acquisitionMode = albumPayload.acquisitionMode
            || (Array.isArray(albumPayload.trackOffers) && albumPayload.trackOffers.length > 0 ? "trackOffers" : "album");

        if (type === "album" && acquisitionMode === "trackOffers") {
            await this.downloadAlbumTrackOffers(commandId, albumPayload, entry);
            return;
        }

        // Download commands carry the slot's selected provider as `provider`
        // (queue-route payloads may use `streamingSource`); only fall back to
        // the default provider when neither is present.
        let activeProvider = String(
            (payload as any).streamingSource || (payload as any).provider || getDefaultStreamingSource(),
        );
        let activeProviderItemId = String(id);
        const primaryProvider = activeProvider;
        const primaryProviderItemId = activeProviderItemId;
        const triedOffers = new Set<string>([makeOfferAttemptKey(activeProvider, activeProviderItemId)]);
        let workingPayload = payload;

        const slot = (payload as any).slot || "stereo";
        const capability = type === "video" ? "video" : (slot === "spatial" ? "spatial" : "stereo");
        const controller = entry.abortController;
        const signal = controller.signal;
        const metadataConfig = getConfigSection("metadata");
        const nextOffer = () => this.nextDownloadOffer(
            this.listFallbackOffersForJob(type, payload, primaryProviderItemId),
            triedOffers,
        );

        const checkCancelInterval = setInterval(() => {
            if (entry.cancelRequested) {
                console.log(`[DOWNLOAD-PROCESSOR] Job #${commandId} cancelled, aborting provider download...\n`);
                controller.abort();
                clearInterval(checkCancelInterval);
            }
        }, 500);

        try {
            while (true) {
                if (entry.cancelRequested || signal.aborted) {
                    throw new Error("Download cancelled");
                }
                if (providerNeedsReauth(activeProvider)) {
                    throw new ProviderAuthError(activeProvider, queueHoldMessage(activeProvider));
                }

                if (String(activeProviderItemId).startsWith("acquisition-plan:")) {
                    const next = nextOffer();
                    if (!next) {
                        throw new Error(`Acquisition plan ${activeProviderItemId} has no downloadable track offers or fallback offers available`);
                    }
                    triedOffers.add(makeOfferAttemptKey(next.provider, next.providerId));
                    activeProvider = next.provider;
                    activeProviderItemId = next.providerId;
                    workingPayload = this.applyOfferToPayload(workingPayload, type, next);
                    entry.provider = activeProvider;
                    entry.providerId = activeProviderItemId;
                    continue;
                }

                const backend = downloadBackendRegistry.resolve(activeProvider, capability);
                if (!backend) {
                    const next = nextOffer();
                    if (!next) {
                        throw new Error(`No download backend found for provider ${activeProvider} with capability ${capability}`);
                    }
                    triedOffers.add(makeOfferAttemptKey(next.provider, next.providerId));
                    activeProvider = next.provider;
                    activeProviderItemId = next.providerId;
                    workingPayload = this.applyOfferToPayload(workingPayload, type, next);
                    entry.provider = activeProvider;
                    entry.providerId = activeProviderItemId;
                    continue;
                }

                const baseDownloadPath = getDownloadWorkspacePath(type, activeProviderItemId, activeProvider, {
                    libraryId: workingPayload.libraryId ?? null,
                    slot: workingPayload.slot ?? null,
                });
                const downloadPath = path.join(baseDownloadPath, `job_${commandId}`);
                entry.downloadPath = downloadPath;
                entry.provider = activeProvider;
                entry.providerId = activeProviderItemId;

                const onProgress = (state: any) => {
                    const sanitizedState = state?.state === "completed"
                        ? { ...state, state: "downloading" as const, statusMessage: state.statusMessage || "Download finished" }
                        : state;
                    this.persistDownloadState(commandId, sanitizedState);
                    downloadEvents.emitProgress(commandId, {
                        providerId: activeProviderItemId,
                        type,
                        quality: workingPayload.quality ?? null,
                        title: workingPayload.title,
                        artist: workingPayload.artist,
                        cover: workingPayload.cover,
                        progress: sanitizedState.progress,
                        currentFileNum: sanitizedState.currentFileNum,
                        totalFiles: sanitizedState.totalFiles,
                        currentTrack: sanitizedState.currentTrack,
                        currentProviderTrackId: sanitizedState.currentProviderTrackId,
                        currentTrackNum: sanitizedState.currentTrackNum,
                        currentVolumeNum: sanitizedState.currentVolumeNum,
                        trackProgress: sanitizedState.trackProgress,
                        trackStatus: sanitizedState.trackStatus,
                        statusMessage: sanitizedState.statusMessage,
                        state: sanitizedState.state,
                        speed: sanitizedState.speed,
                        eta: sanitizedState.eta,
                        size: sanitizedState.size,
                        sizeleft: sanitizedState.sizeleft,
                        tracks: this.getProgressTracksForEvent(commandId, sanitizedState.tracks),
                    });
                };

                try {
                    await executeWithSameOfferRetries(
                        {
                            signal,
                            onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
                                const message = error instanceof Error ? error.message : String(error);
                                console.warn(
                                    `[DOWNLOAD-PROCESSOR] Job #${commandId} same-offer retry ${attempt}/${maxAttempts} `
                                    + `for ${activeProvider}:${activeProviderItemId} in ${delayMs}ms — ${message}`,
                                );
                                this.persistDownloadState(commandId, {
                                    state: "downloading",
                                    statusMessage: `Retrying ${formatProviderLabel(activeProvider)} `
                                        + `(${attempt}/${maxAttempts})…`,
                                });
                            },
                        },
                        async () => {
                            await entry.timer.time("providerPrepMs", () => this.prepareProviderForDownload(activeProvider, downloadPath));
                            if (providerNeedsReauth(activeProvider)) {
                                throw new ProviderAuthError(activeProvider, queueHoldMessage(activeProvider));
                            }
                            await entry.timer.time("transferMs", () => backend.download({
                                provider: activeProvider,
                                entityType: type as "album" | "track" | "video",
                                providerId: activeProviderItemId,
                                downloadPath,
                                trackIds: type === "album"
                                    ? (workingPayload as DownloadAlbumCommand).trackOffers?.map(offer => {
                                        if (offer.provider !== activeProvider) {
                                            throw new Error("Album download track identities must use the selected provider");
                                        }
                                        return offer.providerTrackId;
                                    }) : undefined,
                                quality: workingPayload.quality,
                                slot,
                                metadata: {
                                    artwork_preference: metadataConfig.artwork_preference,
                                    save_lyrics: metadataConfig.save_lyrics,
                                },
                            }, {
                                signal,
                                onProgress,
                            }));
                        },
                    );

                    await this.clearOfferFailureOnSuccess({
                        provider: activeProvider,
                        entityType: type as "album" | "track" | "video",
                        providerId: activeProviderItemId,
                    });

                    if (activeProvider !== primaryProvider) {
                        this.markFallbackSuccessWarning(commandId, primaryProvider, activeProvider);
                    } else {
                        // Promote backend soft warnings (partial SoundCloud album,
                        // skipped DRM/SNIP tracks, Apple unavailable tracks) into completedWithWarning.
                        const buffered = this.progressBuffer.get(commandId)?.state;
                        const downloadState = {
                            ...((CommandQueueManager.get(commandId)?.payload?.downloadState || {}) as DownloadStatePayload),
                            ...(buffered || {}),
                        };
                        const warningMessage = typeof downloadState.warningMessage === "string"
                            ? downloadState.warningMessage.trim()
                            : "";
                        if (warningMessage && downloadState.outcome !== "completedWithWarning") {
                            this.persistDownloadState(commandId, {
                                outcome: "completedWithWarning",
                                warningMessage,
                                statusMessage: warningMessage,
                            });
                        }
                    }
                    // Keep command payload aligned with the offer that actually downloaded.
                    if (
                        activeProvider !== primaryProvider
                        || activeProviderItemId !== primaryProviderItemId
                    ) {
                        await withSqliteWriteGate(() => CommandQueueManager.updateState(commandId, {
                            workerId: entry.workerId,
                            payloadPatch: {
                                ...workingPayload,
                                provider: activeProvider,
                                providerId: activeProviderItemId,
                            } as any,
                        }), 'download:fallback-provenance');
                    }
                    return;
                } catch (error) {
                    if (isDownloadCancellationError(error) || entry.cancelRequested || signal.aborted) {
                        throw error;
                    }
                    const authError = asProviderAuthError(activeProvider, error);
                    if (authError) throw authError;
                    if (error instanceof ProviderUnavailableError && error.availability === "needs_cookies") {
                        await this.recordUnavailableProviderResource(error);
                    } else {
                        await this.recordOfferFailure({
                            provider: error instanceof ProviderUnavailableError ? error.provider : activeProvider,
                            entityType: (error instanceof ProviderUnavailableError ? error.entityType : type) as OfferFailureTarget["entityType"],
                            providerId: error instanceof ProviderUnavailableError ? error.providerId : activeProviderItemId,
                        }, error);
                    }
                    const next = nextOffer();
                    if (!next) {
                        // The error is the last provider's; without this the
                        // failed job names only the provider it started on.
                        if (activeProvider !== primaryProvider) {
                            this.persistDownloadState(commandId, { primaryProvider, fallbackProvider: activeProvider });
                        }
                        throw error;
                    }
                    console.warn(
                        `[DOWNLOAD-PROCESSOR] Job #${commandId} falling back from `
                        + `${activeProvider}:${activeProviderItemId} to ${next.provider}:${next.providerId} `
                        + `after: ${error instanceof Error ? error.message : String(error)}`,
                    );
                    // The next offer downloads into its own folder.
                    await this.cleanupDownloadSourcePath(downloadPath);
                    const failedProvider = activeProvider;
                    triedOffers.add(makeOfferAttemptKey(next.provider, next.providerId));
                    activeProvider = next.provider;
                    activeProviderItemId = next.providerId;
                    workingPayload = this.applyOfferToPayload(workingPayload, type, next);
                    entry.provider = activeProvider;
                    entry.providerId = activeProviderItemId;
                    this.persistDownloadState(commandId, {
                        state: "downloading",
                        statusMessage: next.provider === failedProvider
                            ? `Trying another ${formatProviderLabel(next.provider)} source…`
                            : `Falling back to ${formatProviderLabel(next.provider)}…`,
                    });
                }
            }
        } finally {
            clearInterval(checkCancelInterval);
        }
    }

    private nextDownloadOffer(
        ranked: readonly RankedDownloadOffer[],
        tried: ReadonlySet<string>,
    ): RankedDownloadOffer | null {
        const skipped = new Set(tried);
        while (true) {
            const next = nextOfferAfterTried(ranked, skipped);
            if (!next) return null;
            if (
                streamingProviderManager.canAccessMedia(next.provider)
                && !providerNeedsReauth(next.provider)
            ) return next;
            skipped.add(makeOfferAttemptKey(next.provider, next.providerId));
        }
    }

    private listFallbackOffersForJob(
        type: DownloadJobType,
        payload: DownloadCommand,
        providerItemId: string,
    ): RankedDownloadOffer[] {
        if (type === "album") {
            const ranked = listRankedAlbumOffers(
                payload.releaseGroupMbid || payload.albumId || null,
                payload.slot || null,
            );
            const trackOffers = (payload as DownloadAlbumCommand).trackOffers;
            if (!Array.isArray(trackOffers) || trackOffers.length === 0) return ranked;
            return ranked.filter((offer) => remapAlbumTrackOffersForFallback(
                trackOffers,
                offer,
                payload.slot,
            ) != null);
        }
        if (type === "track") {
            return listRankedTrackOffers({
                trackMbid: payload.canonicalTrackMbid || null,
                recordingMbid: payload.canonicalRecordingMbid || null,
                librarySlot: payload.slot || "stereo",
            });
        }
        const recordingRef = String(
            payload.canonicalRecordingId
            || payload.canonicalRecordingMbid
            || providerItemId
            || "",
        ).trim();
        return listRankedVideoOffers(recordingRef);
    }

    private applyOfferToPayload(
        payload: DownloadCommand,
        type: DownloadJobType,
        offer: RankedDownloadOffer,
    ): DownloadCommand {
        return applyFallbackOfferToPayload(payload, type, offer);
    }

    private markFallbackSuccessWarning(
        commandId: number,
        primaryProvider: string,
        fallbackProvider: string,
    ): void {
        const warningMessage = formatFallbackSuccessMessage(fallbackProvider, primaryProvider);
        this.persistDownloadState(commandId, {
            outcome: "completedWithWarning",
            warningMessage,
            statusMessage: warningMessage,
            primaryProvider,
            fallbackProvider,
        });
        console.log(`[DOWNLOAD-PROCESSOR] Job #${commandId}: ${warningMessage}`);
    }

    /**
     * Hybrid / partial album fetch: download only the missing track offers into
     * one job workspace, keeping catalog-anchored downloadState.tracks in sync.
     */
    private async recordUnavailableProviderResource(
        error: unknown,
        fallback?: { provider: string; entityType: "track" | "album" | "release" | "video"; providerId: string },
    ): Promise<void> {
        let provider = fallback?.provider;
        let entityType: OfferFailureTarget["entityType"] | undefined = fallback?.entityType;
        let providerId = fallback?.providerId;
        let reason = error instanceof Error ? error.message : String(error);
        let availability = "unavailable";

        if (error instanceof ProviderUnavailableError) {
            provider = error.provider;
            entityType = error.entityType;
            providerId = error.providerId;
            reason = error.message;
            availability = error.availability;
        } else if (!provider || !entityType || !providerId) {
            return;
        }

        const offer = { provider, entityType, providerId };
        await withSqliteWriteGate(() => {
            storeOfferAvailability(db, offer, availability, reason);
            clearOfferFailureStreak(db, offer);
            curateArtistsUsingOffer(db, offer);
        }, 'download:unavailable-resource');
    }

    private async recordOfferFailure(
        target: OfferFailureTarget,
        error: unknown,
    ): Promise<{ markedUnavailable: boolean; count: number }> {
        if (error instanceof ProviderUnavailableError && error.availability === "other_quality"
            && await RefreshAlbumService.refreshRefusedQuality(target).catch(() => false)) {
            return { markedUnavailable: false, count: 0 };
        }
        const result = await assessOfferDownloadFailure(db, { ...target, error });
        return { markedUnavailable: result.markedUnavailable, count: result.count };
    }

    private async clearOfferFailureOnSuccess(target: OfferFailureTarget): Promise<void> {
        if (!hasOfferFailureStreakOrNeedsCookies(db, target)) return;
        await withSqliteWriteGate(() => {
            clearOfferFailureStateOnSuccess(db, target);
        }, 'download:clear-offer-failure');
    }

    private async downloadAlbumTrackOffers(
        commandId: number,
        payload: DownloadAlbumCommand,
        entry: ActiveDownload,
    ): Promise<void> {
        const currentJob = CommandQueueManager.get(commandId);
        const currentPayload = (currentJob?.payload || payload) as DownloadAlbumCommand;
        const offers = Array.isArray(currentPayload.trackOffers) ? currentPayload.trackOffers : [];
        if (offers.length === 0) {
            throw new Error("DownloadAlbum trackOffers mode requires at least one track offer");
        }

        validateExecutionManifest(db, currentPayload);
        const defaultProvider = currentPayload.provider || getDefaultStreamingSource();
        const workspaceKey = String(payload.releaseGroupMbid || payload.providerId || commandId);
        const baseDownloadPath = getDownloadWorkspacePath("album", workspaceKey, defaultProvider, {
            libraryId: currentPayload.libraryId ?? null,
            slot: currentPayload.slot ?? null,
        });
        const downloadPath = path.join(baseDownloadPath, `job_${commandId}`);
        entry.downloadPath = downloadPath;
        fs.mkdirSync(downloadPath, { recursive: true });

        const slot = payload.slot || "stereo";
        const capability = slot === "spatial" ? "spatial" : "stereo";
        const metadataConfig = getConfigSection("metadata");
        const controller = entry.abortController;
        const signal = controller.signal;

        const tracks: DownloadTrackStateEntry[] = Array.isArray(currentPayload.downloadState?.tracks)
            ? [...currentPayload.downloadState!.tracks!]
            : offers.map((offer) => ({
                title: offer.title || "Unknown Track",
                trackNum: offer.trackNum ?? undefined,
                volumeNum: offer.volumeNum ?? undefined,
                status: "queued" as const,
                providerTrackId: offer.providerTrackId,
                provider: offer.provider,
                quality: offer.quality,
                canonicalTrackMbid: offer.canonicalTrackMbid,
                canonicalRecordingMbid: offer.canonicalRecordingMbid,
            }));

        const totalFiles = Math.max(
            Number(currentPayload.downloadState?.totalFiles) || 0,
            tracks.length,
            offers.length,
        );

        const finishedOffers = this.keepFinishedTracks(downloadPath, new Set(offers.map((offer) => offer.providerTrackId)));
        for (const offer of offers) {
            const trackIndex = finishedOffers.has(offer.providerTrackId) ? resolveDownloadTrackOfferIndex(tracks, offer) : -1;
            if (trackIndex >= 0) tracks[trackIndex] = { ...tracks[trackIndex], status: "completed" };
        }
        const unavailableOffers = new Map<string, string>();
        const failedOffers = new Map<string, string>();
        let firstFailedError: unknown = null;
        const durableOffers = offers.map((offer) => ({ ...offer }));
        const persistFallbackOffer = async (offerIndex: number, offer: DownloadTrackOffer): Promise<void> => {
            durableOffers[offerIndex] = { ...offer };
            const updated = await withSqliteWriteGate(() => CommandQueueManager.updateState(commandId, {
                workerId: entry.workerId,
                payloadPatch: { trackOffers: durableOffers } as any,
            }), 'download:track-fallback-provenance');
            if (!updated) {
                throw new Error("Download attempt lost durable ownership while recording fallback provenance");
            }
        };

        const emitProgress = (partial: DownloadStatePayload) => {
            this.persistDownloadState(commandId, partial);
            downloadEvents.emitProgress(commandId, {
                providerId: String(payload.providerId || workspaceKey),
                type: "album",
                quality: payload.quality ?? null,
                title: payload.title,
                artist: payload.artist,
                cover: payload.cover,
                progress: partial.progress !== undefined ? partial.progress : null,
                currentFileNum: partial.currentFileNum ?? 0,
                totalFiles: partial.totalFiles ?? 0,
                currentTrack: partial.currentTrack,
                currentProviderTrackId: partial.currentProviderTrackId,
                currentTrackNum: partial.currentTrackNum,
                currentVolumeNum: partial.currentVolumeNum,
                trackProgress: partial.trackProgress,
                trackStatus: partial.trackStatus,
                statusMessage: partial.statusMessage,
                state: partial.state,
                speed: partial.speed,
                eta: partial.eta,
                size: partial.size,
                sizeleft: partial.sizeleft,
                tracks: this.getProgressTracksForEvent(commandId, partial.tracks),
            });
        };

        // The next offer stays on this provider, preserving exact same-provider
        // fallback provenance for the subsequent importer. A whole-album fallback
        // switches the command provider and remaps every offer; a per-track offer
        // cannot change provider alone.
        const nextTrackOffer = (offer: DownloadTrackOffer, tried: ReadonlySet<string>) => this.nextDownloadOffer(
            listRankedTrackOffers({
                trackMbid: offer.canonicalTrackMbid,
                recordingMbid: offer.canonicalRecordingMbid,
                librarySlot: slot,
            }).filter((candidate) => candidate.provider === defaultProvider),
            tried,
        );

        const checkCancelInterval = setInterval(() => {
            if (entry.cancelRequested) {
                console.log(`[DOWNLOAD-PROCESSOR] Job #${commandId} cancelled, aborting track-offer download...\n`);
                controller.abort();
                clearInterval(checkCancelInterval);
            }
        }, 500);

        try {
            // Check all occurrences before acquiring any media, preserving exact
            // same-provider fallback provenance for the subsequent importer.
            emitProgress({ state: "downloading", progress: 0, totalFiles, tracks, statusMessage: "Checking track availability" });
            for (let index = 0; index < offers.length; index++) {
                emitProgress({
                    state: "downloading",
                    progress: 0,
                    totalFiles,
                    currentFileNum: index + 1,
                    statusMessage: `Checking track availability (${index + 1}/${offers.length})`,
                    subphaseTick: true,
                    tracks,
                });
                if (finishedOffers.has(offers[index].providerTrackId)) continue;
                let offer = { ...offers[index] };
                const tried = new Set<string>();
                while (true) {
                    const provider = offer.provider || defaultProvider;
                    tried.add(makeOfferAttemptKey(provider, offer.providerTrackId));
                    const backend = downloadBackendRegistry.resolve(provider, capability);
                    if (!backend) throw new Error(`No download backend found for provider ${provider}`);
                    try {
                        await executeWithSameOfferRetries(
                            { signal },
                            async () => {
                                await entry.timer.time("preflightMs", async () => backend.preflight?.({ provider, entityType: "track",
                                    providerId: offer.providerTrackId, downloadPath, quality: offer.quality, slot }, { signal }));
                            }
                        );
                        break;
                    } catch (error) {
                        if (isDownloadCancellationError(error) || entry.cancelRequested || signal.aborted) {
                            throw error;
                        }
                        const authError = asProviderAuthError(provider, error);
                        if (authError) throw authError;
                        const isUnavailable = error instanceof ProviderUnavailableError
                            || isAppleUnavailableTrackError(error instanceof Error ? error.message : String(error));
                        if (isUnavailable) {
                            if (!(error instanceof ProviderUnavailableError) || error.availability !== "needs_cookies") {
                                await this.recordOfferFailure({
                                    provider,
                                    entityType: "track",
                                    providerId: offer.providerTrackId,
                                }, error);
                            } else {
                                await this.recordUnavailableProviderResource(error, {
                                    provider,
                                    entityType: "track",
                                    providerId: offer.providerTrackId,
                                });
                            }
                        }
                        const next = nextTrackOffer(offer, tried);
                        if (!next) {
                            if (isUnavailable) {
                                const reason = error instanceof Error ? error.message : String(error);
                                unavailableOffers.set(offer.providerTrackId, reason);
                                break;
                            }
                            if (isTimeoutError(error)) {
                                console.warn(
                                    `[DOWNLOAD-PROCESSOR] Job #${commandId} track preflight timed out for `
                                    + `${provider}:${offer.providerTrackId} after retries; deferring to download phase`,
                                );
                                break;
                            }
                            throw error;
                        }
                        offer = applyFallbackTrackOffer(offer, next);
                        await persistFallbackOffer(index, offer);
                    }
                }
                const trackIndex = resolveDownloadTrackOfferIndex(tracks, offers[index]);
                if (trackIndex < 0) throw new Error(`Download offer ${offer.providerTrackId} has no unique catalogue track occurrence`);
                const unavailableReason = unavailableOffers.get(offer.providerTrackId);
                tracks[trackIndex] = {
                    ...tracks[trackIndex],
                    status: unavailableReason ? "error" : "queued",
                    ...(unavailableReason ? { reason: unavailableReason } : {}),
                    providerTrackId: offer.providerTrackId,
                    provider: offer.provider || defaultProvider,
                };
                offers[index] = offer;
            }
            for (let offerIndex = 0; offerIndex < offers.length; offerIndex++) {
                if (entry.cancelRequested || signal.aborted) {
                    throw new Error("Download cancelled");
                }

                let offer = { ...offers[offerIndex] };
                if ([finishedOffers, unavailableOffers, failedOffers].some((offersDone) => offersDone.has(offer.providerTrackId))) {
                    continue;
                }
                const primaryOfferProvider = offer.provider || defaultProvider;
                const tried = new Set<string>([
                    makeOfferAttemptKey(primaryOfferProvider, offer.providerTrackId),
                ]);

                const trackIndex = resolveDownloadTrackOfferIndex(tracks, offer);
                if (trackIndex < 0) {
                    throw new Error(`Download offer ${offer.providerTrackId} has no unique catalogue track occurrence`);
                }

                let downloaded = false;
                while (!downloaded) {
                    const providerId = offer.provider || defaultProvider;
                    const backend = downloadBackendRegistry.resolve(providerId, capability);
                    if (!backend) {
                        const next = nextTrackOffer(offer, tried);
                        if (!next) {
                            throw new Error(`No download backend found for provider ${providerId} with capability ${capability}`);
                        }
                        tried.add(makeOfferAttemptKey(next.provider, next.providerId));
                        offer = applyFallbackTrackOffer(offer, next);
                        await persistFallbackOffer(offerIndex, offer);
                        continue;
                    }

                    if (trackIndex >= 0) {
                        tracks[trackIndex] = {
                            ...tracks[trackIndex],
                            status: "downloading",
                            providerTrackId: offer.providerTrackId,
                            provider: providerId,
                        };
                    }

                    const currentFileNum = trackIndex + 1;
                    const completedBefore = deriveCatalogFileProgress(tracks)?.completed ?? 0;
                    emitProgress({
                        state: "downloading",
                        currentFileNum,
                        totalFiles,
                        progress: Math.round((completedBefore / totalFiles) * 100),
                        currentTrack: offer.title || tracks[trackIndex]?.title,
                        currentProviderTrackId: offer.providerTrackId,
                        currentTrackNum: offer.trackNum ?? tracks[trackIndex]?.trackNum,
                        currentVolumeNum: offer.volumeNum ?? tracks[trackIndex]?.volumeNum,
                        trackStatus: "downloading",
                        statusMessage: `Downloading track ${currentFileNum}/${totalFiles}`,
                        tracks,
                    });

                    const trackDownloadPath = path.join(downloadPath, `track_${offer.providerTrackId}`);
                    fs.mkdirSync(trackDownloadPath, { recursive: true });

                    try {
                        await executeWithSameOfferRetries(
                            {
                                signal,
                                onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
                                    const message = error instanceof Error ? error.message : String(error);
                                    console.warn(
                                        `[DOWNLOAD-PROCESSOR] Job #${commandId} track same-offer retry `
                                        + `${attempt}/${maxAttempts} for ${providerId}:${offer.providerTrackId} `
                                        + `in ${delayMs}ms — ${message}`,
                                    );
                                    emitProgress({
                                        state: "downloading",
                                        statusMessage: `Retrying ${formatProviderLabel(providerId)} `
                                            + `(${attempt}/${maxAttempts})…`,
                                        tracks,
                                    });
                                },
                            },
                            async () => {
                                await entry.timer.time("providerPrepMs", () => this.prepareProviderForDownload(providerId, trackDownloadPath));
                                await entry.timer.time("transferMs", () => backend.download({
                                    provider: providerId,
                                    entityType: "track",
                                    providerId: offer.providerTrackId,
                                    downloadPath: trackDownloadPath,
                                    quality: offer.quality ?? payload.quality,
                                    slot,
                                    metadata: {
                                        artwork_preference: metadataConfig.artwork_preference,
                                        save_lyrics: metadataConfig.save_lyrics,
                                    },
                                }, {
                                    signal,
                                    onProgress: (state: any) => {
                                        emitProgress({
                                            state: "downloading",
                                            currentFileNum,
                                            totalFiles,
                                            progress: Math.round(((completedBefore + ((state.trackProgress ?? state.progress ?? 0) / 100)) / totalFiles) * 100),
                                            currentTrack: offer.title || state.currentTrack || tracks[trackIndex]?.title,
                                            currentProviderTrackId: offer.providerTrackId,
                                            currentTrackNum: offer.trackNum ?? tracks[trackIndex]?.trackNum,
                                            currentVolumeNum: offer.volumeNum ?? tracks[trackIndex]?.volumeNum,
                                            trackProgress: state.trackProgress ?? state.progress,
                                            trackStatus: state.trackStatus || "downloading",
                                            statusMessage: state.statusMessage || `Downloading track ${currentFileNum}/${totalFiles}`,
                                            speed: state.speed,
                                            eta: state.eta,
                                            size: state.size,
                                            sizeleft: state.sizeleft,
                                            tracks,
                                        });
                                    },
                                }));
                            },
                        );

                        this.flattenTrackOfferWorkspace(trackDownloadPath, downloadPath, offer.providerTrackId);
                        await this.clearOfferFailureOnSuccess({
                            provider: providerId,
                            entityType: "track",
                            providerId: offer.providerTrackId,
                        });

                        if (trackIndex >= 0) {
                            tracks[trackIndex] = {
                                ...tracks[trackIndex],
                                status: "completed",
                                providerTrackId: offer.providerTrackId,
                                provider: providerId,
                            };
                        }
                        emitProgress({ state: 'downloading', currentFileNum, totalFiles,
                            progress: Math.round(((deriveCatalogFileProgress(tracks)?.completed ?? 0) / totalFiles) * 100),
                            currentProviderTrackId: offer.providerTrackId,
                            currentTrackNum: offer.trackNum ?? tracks[trackIndex]?.trackNum,
                            currentVolumeNum: offer.volumeNum ?? tracks[trackIndex]?.volumeNum,
                            trackStatus: 'completed', trackProgress: 100, tracks });
                        downloaded = true;
                    } catch (error) {
                        if (isDownloadCancellationError(error) || entry.cancelRequested || signal.aborted) {
                            throw error;
                        }
                        const authError = asProviderAuthError(providerId, error);
                        if (authError) throw authError;
                        // The import takes every file it finds, and refuses the album for one that has no offer.
                        fs.rmSync(trackDownloadPath, { recursive: true, force: true });
                        let isUnavailable = error instanceof ProviderUnavailableError
                            || isAppleUnavailableTrackError(error instanceof Error ? error.message : String(error));
                        if (isUnavailable) {
                            if (!(error instanceof ProviderUnavailableError) || error.availability !== "needs_cookies") {
                                await this.recordOfferFailure({
                                    provider: providerId,
                                    entityType: "track",
                                    providerId: offer.providerTrackId,
                                }, error);
                            } else {
                                await this.recordUnavailableProviderResource(error, {
                                    provider: providerId,
                                    entityType: "track",
                                    providerId: offer.providerTrackId,
                                });
                            }
                        } else {
                            const repeated = await this.recordOfferFailure({
                                provider: providerId,
                                entityType: "track",
                                providerId: offer.providerTrackId,
                            }, error);
                            if (repeated.markedUnavailable) {
                                isUnavailable = true;
                            }
                        }
                        const next = nextTrackOffer(offer, tried);
                        if (!next) {
                            if (isUnavailable) {
                                const reason = error instanceof Error ? error.message : String(error);
                                unavailableOffers.set(offer.providerTrackId, reason);
                                if (trackIndex >= 0) {
                                    tracks[trackIndex] = {
                                        ...tracks[trackIndex],
                                        status: "error",
                                        reason,
                                        providerTrackId: offer.providerTrackId,
                                        provider: providerId,
                                    };
                                }
                                emitProgress({
                                    state: "downloading",
                                    currentFileNum,
                                    totalFiles,
                                    progress: Math.round(((deriveCatalogFileProgress(tracks)?.completed ?? 0) / totalFiles) * 100),
                                    currentProviderTrackId: offer.providerTrackId,
                                    currentTrackNum: offer.trackNum ?? tracks[trackIndex]?.trackNum,
                                    currentVolumeNum: offer.volumeNum ?? tracks[trackIndex]?.volumeNum,
                                    trackStatus: "error",
                                    statusMessage: reason,
                                    tracks,
                                });
                                break;
                            }

                            if (classifyDownloadFailure(error) !== "transient") {
                                throw error;
                            }

                            const reason = error instanceof Error ? error.message : String(error);
                            if (!firstFailedError) {
                                firstFailedError = error;
                            }
                            failedOffers.set(offer.providerTrackId, reason);
                            if (trackIndex >= 0) {
                                tracks[trackIndex] = {
                                    ...tracks[trackIndex],
                                    status: "error",
                                    reason,
                                    providerTrackId: offer.providerTrackId,
                                    provider: providerId,
                                };
                            }
                            emitProgress({
                                state: "downloading",
                                currentFileNum,
                                totalFiles,
                                progress: Math.round(((deriveCatalogFileProgress(tracks)?.completed ?? 0) / totalFiles) * 100),
                                currentProviderTrackId: offer.providerTrackId,
                                currentTrackNum: offer.trackNum ?? tracks[trackIndex]?.trackNum,
                                currentVolumeNum: offer.volumeNum ?? tracks[trackIndex]?.volumeNum,
                                trackStatus: "error",
                                statusMessage: reason,
                                tracks,
                            });
                            break;
                        }
                        console.warn(
                            `[DOWNLOAD-PROCESSOR] Job #${commandId} track falling back from `
                            + `${providerId}:${offer.providerTrackId} to ${next.provider}:${next.providerId}`,
                        );
                        tried.add(makeOfferAttemptKey(next.provider, next.providerId));
                        offer = applyFallbackTrackOffer(offer, next);
                        await persistFallbackOffer(offerIndex, offer);
                        emitProgress({
                            state: "downloading",
                            statusMessage: `Trying another ${formatProviderLabel(next.provider)} source…`,
                            tracks,
                        });
                    }
                }
            }

            const completedFiles = deriveCatalogFileProgress(tracks)?.completed ?? 0;
            const completedOffersCount = offers.filter((o) => !unavailableOffers.has(o.providerTrackId) && !failedOffers.has(o.providerTrackId)).length;
            if (completedOffersCount === 0) {
                const libraryRow = this.getCanonicalAlbumDownloadProgress(String(payload.providerId || workspaceKey), currentPayload);
                const libraryDone = Math.max(completedFiles, libraryRow?.done ?? 0);
                const albumTotal = Math.max(totalFiles, libraryRow?.total ?? 0);
                const tracksCoverAlbum = albumTotal > 0
                    && libraryDone > 0
                    && (libraryDone >= albumTotal || libraryDone + unavailableOffers.size >= albumTotal);

                if (firstFailedError) {
                    throw firstFailedError instanceof Error ? firstFailedError : new Error(String(firstFailedError));
                }
                if (!tracksCoverAlbum) {
                    if (unavailableOffers.size > 0) {
                        const firstReason = Array.from(unavailableOffers.values())[0];
                        throw new ProviderUnavailableError(
                            defaultProvider,
                            "album",
                            String(payload.providerId || workspaceKey),
                            `All tracks unavailable: ${firstReason}`,
                        );
                    }
                    throw new Error("No tracks downloaded");
                }
            }

            const finishState: DownloadStatePayload = {
                state: "downloading",
                currentFileNum: Math.min(totalFiles, completedFiles),
                totalFiles,
                progress: Math.round((completedFiles / totalFiles) * 100),
                trackStatus: "completed",
                statusMessage: "Download finished, preparing import",
                tracks,
            };
            const warnings: string[] = [];
            if (unavailableOffers.size > 0) {
                warnings.push(
                    `Completed with ${unavailableOffers.size} unavailable track(s) [${Array.from(unavailableOffers.entries()).map(([id, r]) => `${id}: ${r}`).join("; ")}]`,
                );
            }
            if (failedOffers.size > 0) {
                warnings.push(
                    `Completed with ${failedOffers.size} failed track(s) [${Array.from(failedOffers.entries()).map(([id, r]) => `${id}: ${r}`).join("; ")}]`,
                );
            }
            if (warnings.length > 0) {
                const warningMessage = warnings.join(" ");
                finishState.outcome = "completedWithWarning";
                finishState.warningMessage = warningMessage;
                finishState.statusMessage = warningMessage;
            }
            emitProgress(finishState);
        } finally {
            clearInterval(checkCancelInterval);
        }
    }

    /** What an interrupted run finished. The rest goes: a half track, or one that has another source by now. */
    private keepFinishedTracks(albumDownloadPath: string, wanted: ReadonlySet<string>): Set<string> {
        const finished = new Set<string>();
        for (const entry of fs.readdirSync(albumDownloadPath, { withFileTypes: true })) {
            const { name, ext } = path.parse(entry.name);
            if (entry.isFile() && !this.isAudioExtension(ext)) continue;
            if (entry.isFile() && wanted.has(name)) finished.add(name);
            else fs.rmSync(path.join(albumDownloadPath, entry.name), { recursive: true, force: true });
        }
        return finished;
    }

    private flattenTrackOfferWorkspace(
        trackDownloadPath: string,
        albumDownloadPath: string,
        providerTrackId?: string,
    ): void {
        if (!fs.existsSync(trackDownloadPath)) return;
        const preferredStem = String(providerTrackId || "").trim();
        const walk = (dir: string) => {
            for (const entryName of fs.readdirSync(dir)) {
                const fullPath = path.join(dir, entryName);
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    walk(fullPath);
                    continue;
                }
                const ext = path.extname(entryName);
                // Hybrid tips must land as {providerTrackId}{ext} so organize can
                // basename-match regardless of which tip album directory tiddl used.
                const destName = preferredStem && this.isAudioExtension(ext)
                    ? `${preferredStem}${ext.toLowerCase()}`
                    : entryName;
                let dest = path.join(albumDownloadPath, destName);
                if (path.resolve(fullPath) === path.resolve(dest)) continue;
                if (fs.existsSync(dest) && path.resolve(fullPath) !== path.resolve(dest)) {
                    if (preferredStem && this.isAudioExtension(ext)) {
                        // Same tip id already flattened — keep the first copy.
                        try {
                            fs.rmSync(fullPath, { force: true });
                        } catch {
                            // ignore
                        }
                        continue;
                    }
                    const base = path.parse(entryName);
                    dest = path.join(albumDownloadPath, `${base.name}-${Date.now()}${base.ext}`);
                }
                fs.renameSync(fullPath, dest);
            }
        };
        walk(trackDownloadPath);
        try {
            fs.rmSync(trackDownloadPath, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup of the per-track staging folder.
        }
    }

    private isAudioExtension(ext: string): boolean {
        const normalized = String(ext || "").toLowerCase();
        return [".flac", ".m4a", ".mp3", ".aac", ".alac", ".wav", ".aiff", ".aif", ".ogg", ".opus"].includes(normalized);
    }

    /**
     * Cancel one queue item without pausing unrelated downloads.
     *
     * Provider downloads transition to cancelled before their AbortSignal is
     * fired. Active imports retain their started status as a duplicate-work
     * barrier while a persisted cancellation marker drains them to the next safe
     * checkpoint. Their cancellation only resolves after staging cleanup; files
     * already organized into a library root are deliberately not rolled back.
     */
    async cancelJob(commandId: number): Promise<void> {
        const currentJob = CommandQueueManager.get(commandId);
        if (!currentJob) {
            return;
        }

        const activeDownload = this.activeDownloads.get(commandId);
        if (activeDownload) {
            activeDownload.cancelRequested = true;
            this.explicitlyCancelledDownloads.add(commandId);
            activeDownload.abortController.abort();
            CommandQueueManager.cancel(commandId);
            DownloadWaitQueue.removeByCommandId(commandId);
        } else if (this.activeImports.has(commandId)) {
            // Cannot abort active import; mark as cancelled for when it finishes
            const activeImport = this.activeImports.get(commandId);
            const marked = await withSqliteWriteGate(() => CommandQueueManager.updateState(commandId, {
                workerId: activeImport?.workerId || undefined,
                payloadPatch: { importCancellationRequested: true } as any,
                blockedReason: 'cancellation requested',
            }), 'download:cancel-import');
            if (marked) {
                this.explicitlyCancelledDownloads.add(commandId);
                await activeImport?.promise;
            }
        } else if (currentJob.status === 'queued' || currentJob.status === 'started') {
            this.pendingImports = this.pendingImports.filter((entry) => entry.commandId !== commandId);
            this.attemptOwners.delete(commandId);
            await withSqliteWriteGate(() => {
                CommandQueueManager.cancel(commandId);
                DownloadWaitQueue.removeByCommandId(commandId);
            }, 'download:cancel');
        }
    }

    /**
     * Halt processing without recording an operator pause.
     *
     * Shutdown has to stop in-flight downloads, but it must not persist that
     * stop: a restart would then come back paused and never resume on its own.
     * Only an explicit operator pause is durable.
     */
    private haltProcessing(): void {
        this.isPaused = true;

        // Flush any buffered progress writes before pausing/shutdown.
        this.flushProgressBuffer();

        // Abort every in-flight download so the queue halts promptly.
        for (const [commandId, entry] of this.activeDownloads) {
            console.log(`[DOWNLOAD-PROCESSOR] Cancelling current job: ${commandId}`);
            entry.cancelRequested = true;
            entry.abortController.abort();
        }

        downloadEvents.emitQueueStatus(true);
    }

    async pause(): Promise<void> {
        console.log('[DOWNLOAD-PROCESSOR] Pausing queue...');
        await setDownloadQueuePaused(true);
        this.haltProcessing();
        console.log('[DOWNLOAD-PROCESSOR] Queue paused');
    }

    /** Shutdown-only halt. Leaves the persisted pause state untouched. */
    async suspend(): Promise<void> {
        console.log('[DOWNLOAD-PROCESSOR] Suspending queue for shutdown...');
        this.suspended = true;
        clearInterval(this.importAdmissionWatchdog);
        this.importAdmissionWatchdog = undefined;
        clearTimeout(this.retryWakeTimer);
        this.retryWakeTimer = undefined;
        this.haltProcessing();
        // Downloads were aborted above and are requeued on restart. Imports
        // mutate the library, so let the running ones finish instead.
        if (this.activeImports.size > 0) {
            console.log(`[DOWNLOAD-PROCESSOR] Waiting up to ${Math.round(SHUTDOWN_IMPORT_DRAIN_MS / 1000)}s for ${this.activeImports.size} running import(s) to finish...`);
            const unfinished = await drainActiveImports(this.activeImports, SHUTDOWN_IMPORT_DRAIN_MS);
            if (unfinished.length > 0) {
                console.warn(`[DOWNLOAD-PROCESSOR] Import(s) still running at shutdown: ${unfinished.map((id) => `#${id}`).join(', ')}`);
            }
        }
        this.flushProgressBuffer();
        console.log('[DOWNLOAD-PROCESSOR] Queue suspended');
    }

    async resume(): Promise<void> {
        if (process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') {
            // Ensure QA / LAN testing can't accidentally start real downloads.
            this.isPaused = true;
            downloadEvents.emitQueueStatus(true);
            return;
        }

        console.log('[DOWNLOAD-PROCESSOR] Resuming queue...');
        await setDownloadQueuePaused(false);
        this.suspended = false;
        this.isPaused = false;

        downloadEvents.emitQueueStatus(false);
        // Wake the queue loop without blocking the caller on a full download lifecycle.
        this.scheduleNext();
    }

    isActivelyProcessingJob(commandId: number): boolean {
        return this.activeDownloads.has(commandId) || this.activeImports.has(commandId);
    }

    getStatus(): {
        isPaused: boolean;
        processing: boolean;
        currentJobId?: number;
        currentProviderId?: string;
        currentType?: string;
        activeDownloads: number;
        activeDownloadIds: number[];
        activeImports: number;
        activeImportIds: number[];
        waitMessage?: string;
    } {
        // currentJobId/currentProviderId/currentType describe the first active
        // download slot for backward-compatible status display; use
        // activeDownloadIds for the full set.
        const first = this.activeDownloads.entries().next().value as [number, ActiveDownload] | undefined;
        return {
            isPaused: this.isPaused,
            processing: this.activeDownloads.size > 0 || this.activeImports.size > 0,
            currentJobId: first?.[0],
            currentProviderId: first?.[1].providerId,
            currentType: first?.[1].type,
            activeDownloads: this.activeDownloads.size,
            activeDownloadIds: Array.from(this.activeDownloads.keys()),
            activeImports: this.activeImports.size,
            activeImportIds: Array.from(this.activeImports.keys()),
            ...(this.spaceShortage ? { waitMessage: `Downloads wait for disk space. ${this.spaceShortage}` } : {}),
        };
    }
}

type DownloadProcessorStatus = ReturnType<DownloadProcessor['getStatus']>;

type DownloadWorkerRequestKind = 'initialize' | 'processQueue' | 'pause' | 'suspend' | 'resume' | 'cancelJob';

type DownloadWorkerToMainMessage =
    | { kind: 'ready' }
    | { kind: 'alive' }
    | { kind: 'status'; status: DownloadProcessorStatus }
    | { kind: 'downloadEvent'; event: string; payload: unknown }
    | { kind: 'event'; event: string; payload: unknown }
    | { kind: 'runImport'; job: ImportJob }
    | { kind: 'response'; requestId: number; ok: true }
    | { kind: 'response'; requestId: number; ok: false; error: string };

/** What the main thread tells the download worker about an import that it asked for. */
export type ImportRunMessage =
    | { kind: 'importProgress'; commandId: number; state: unknown }
    | { kind: 'importSettled'; commandId: number; error?: { name: string; message: string } };

type DownloadWorkerRequest = {
    kind: DownloadWorkerRequestKind;
    requestId: number;
    commandId?: number;
};

function resolveDownloadWorkerSpawn(): { entry: string; workerData: Record<string, unknown> } {
    return resolveWorkerEntry(import.meta.url, "download-processor-worker-entry", {
        [DOWNLOAD_WORKER_MARKER]: true,
        ...sqliteWriteMutexWorkerData(),
        ...mediaFileLockWorkerData(),
        ...diskAdmissionWorkerData(),
        ...providerRequestWorkerData(),
    });
}

export class DownloadProcessorWorkerProxy {
    private worker?: Worker;
    private workerSqliteWriteMutexOwnerToken = 0;
    private nextRequestId = 1;
    private pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
    private initialized = false;
    private watchdogTimer?: NodeJS.Timeout;
    private watchdogTerminationReason: string | null = null;
    private restartInFlight: Promise<void> | null = null;
    private queuedRestartReason: string | null = null;
    private recoveryReason: string | null = null;
    private recoveryFailures = 0;
    private nextRecoveryAt = 0;
    /** Worker messages never wait for SQLite: a starved lease renewal cannot fake a death. */
    private lastWorkerMessageAt = 0;
    private lastWatchdogAt = 0;
    /** Imports on the command workers for this download worker, with the token that owns each. */
    private importRuns = new Map<number, string>();
    /** Watchdog ticks during which a command waited on the writer or a disk permit. */
    private waitTicks = new Map<number, Array<{ at: number; ms: number }>>();
    private queueKickDeferred = false;
    private workerGeneration = '';
    /** Rows this generation was terminated for; recovery settles each exactly once. */
    private flaggedIds = new Set<number>();
    private status: DownloadProcessorStatus = {
        isPaused: process.env.DISCOGENIUS_START_PAUSED === '1',
        processing: false,
        activeDownloads: 0,
        activeDownloadIds: [],
        activeImports: 0,
        activeImportIds: [],
    };

    async initialize(): Promise<void> {
        this.initialized = true;
        this.subscribeToQueueEvents();
        this.startWatchdog();
        // Boot takes the same path as a worker restart: retire every attempt
        // the previous process owned, then spawn.
        this.scheduleRecoverAndRestart('Discogenius restarted before the download attempt completed');
        await this.restartInFlight;
    }

    private startWatchdog(): void {
        if (this.watchdogTimer) return;
        this.watchdogTimer = setInterval(() => {
            void this.runWatchdogOnce().catch((error) => {
                console.error('[DOWNLOAD-PROCESSOR] Lease watchdog failed:', error);
            });
        }, DOWNLOAD_WATCHDOG_MS);
        this.watchdogTimer.unref();
    }

    /**
     * Lease expiry means a dead worker event loop, and the worker's own
     * messages prove that loop is alive, so a lease starved behind another
     * thread's writer hold is not death. A live loop can still await a promise
     * that never resolves: no progress for DOWNLOAD_NO_PROGRESS_MS catches that,
     * not counting time spent queued for the writer or an HDD/folder permit.
     */
    async runWatchdogOnce(now: Date = new Date()): Promise<boolean> {
        const nowMs = now.getTime();
        const tickMs = this.lastWatchdogAt > 0 ? Math.max(0, nowMs - this.lastWatchdogAt) : 0;
        this.lastWatchdogAt = nowMs;
        const worker = this.worker;
        if (!worker && this.recoveryReason && !this.restartInFlight && nowMs >= this.nextRecoveryAt) {
            this.scheduleRecoverAndRestart(this.recoveryReason);
            return true;
        }
        if (!worker || this.restartInFlight || this.watchdogTerminationReason) return false;
        const contended = isSqliteWriteGateContended(nowMs);
        this.recordWaits(nowMs, tickMs, contended);
        if (contended) return false;
        const workerAlive = Date.now() - this.lastWorkerMessageAt < DOWNLOAD_LEASE_MS;
        const stale = CommandQueueManager.findStaleExecutionLeases({
            types: DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
            now,
            noProgressMs: DOWNLOAD_NO_PROGRESS_MS,
        }).filter((entry) => (entry.reason === 'lease expired' && !workerAlive)
            || (entry.lastProgressAt != null
                && nowMs - parseSqliteDate(entry.lastProgressAt) - this.waitedSince(entry.id, entry.lastProgressAt)
                    >= DOWNLOAD_NO_PROGRESS_MS));
        const summarize = (entries: typeof stale) => entries.slice(0, 5).map((entry) => `#${entry.id} ${entry.reason}`).join(', ');
        // Killing this worker cannot revive a dead generation's owner: settle those rows in place.
        const orphaned = stale.filter((entry) => !entry.workerId.startsWith(`download-attempt:${this.workerGeneration}:`));
        if (orphaned.length > 0) {
            const reason = `Download worker watchdog detected stale execution left by a previous worker: ${summarize(orphaned)}`;
            const result = await withSqliteWriteGate(() => recoverInterruptedDownloadAttempts(
                reason, now, new Set(orphaned.map((entry) => entry.id)), true,
            ), 'download:recover-orphaned');
            console.warn(`[DOWNLOAD-PROCESSOR] ${reason}: ${result.requeued} requeued, ${result.failed} failed closed`);
        }
        // An import has a command worker to itself, so the downloads and the other
        // import go on while only that one stops. `runImport` puts it back.
        const imports = stale.filter((entry) => this.importRuns.get(entry.id) === entry.workerId);
        for (const entry of imports) {
            CommandWorkerPool.abortCommand(entry.id, entry.workerId, `Import stopped by the watchdog: ${summarize([entry])}`);
        }
        const owned = stale.filter((entry) => !orphaned.includes(entry) && !imports.includes(entry));
        if (owned.length === 0) return imports.length > 0;

        this.flaggedIds = new Set(owned.map((entry) => entry.id));
        this.watchdogTerminationReason = `Download worker watchdog detected stale execution: ${summarize(owned)}`;
        console.error(`[DOWNLOAD-PROCESSOR] ${this.watchdogTerminationReason}; terminating worker`);
        // Do not recover before terminate resolves: the old owner must be
        // physically retired before a replacement attempt can be claimed.
        void worker.terminate().catch((error) => {
            console.error('[DOWNLOAD-PROCESSOR] Failed to terminate stale worker:', error);
            // Keep the attempt owned and retry physical termination on the next
            // watchdog pass; never recover while the old worker may still run.
            this.watchdogTerminationReason = null;
        });
        return true;
    }

    private recordWaits(nowMs: number, tickMs: number, contended: boolean): void {
        const active = new Set([...this.status.activeDownloadIds, ...this.status.activeImportIds]);
        for (const id of this.waitTicks.keys()) if (!active.has(id)) this.waitTicks.delete(id);
        if (tickMs === 0 || active.size === 0) return;
        const writerWait = contended || isSqliteWriteMutexWaiter(this.workerSqliteWriteMutexOwnerToken);
        const diskWaits = new Set(diskAdmissionSnapshot().waits.map((wait) => wait.commandId));
        for (const id of active) {
            if (writerWait || diskWaits.has(id) || CommandWorkerPool.isWaitingForWriter(id)) this.waitTicks.set(id, [...(this.waitTicks.get(id) ?? []), { at: nowMs, ms: tickMs }]);
        }
    }

    private waitedSince(commandId: number, lastProgressAt: string): number {
        const since = parseSqliteDate(lastProgressAt);
        return (this.waitTicks.get(commandId) ?? [])
            .reduce((total, tick) => tick.at > since ? total + Math.min(tick.ms, tick.at - since) : total, 0);
    }

    // The worker's own COMMAND_ADDED listener only hears events emitted inside
    // that thread. Enqueues from the main thread (routes) and from command
    // workers (upgrader, monitoring) surface on the main appEvents emitter, so
    // the proxy must relay them into the download worker as a queue kick.
    private queueEventsSubscribed = false;

    private subscribeToQueueEvents(): void {
        if (this.queueEventsSubscribed) return;
        this.queueEventsSubscribed = true;
        appEvents.on(AppEvent.COMMAND_ADDED, (event: CommandEventPayload) => {
            if (!this.initialized || process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') return;
            if (!DOWNLOAD_OR_IMPORT_COMMAND_NAMES.includes(event.type as (typeof DOWNLOAD_OR_IMPORT_COMMAND_NAMES)[number])) return;
            void this.processQueue();
        });
        // DownloadMissing writes wait-table rows with no command yet, then emits
        // QUEUE_CLEARED. Without this kick those rows sit forever: processQueue
        // is what claimNext()s a wait row into a Download* command.
        appEvents.on(AppEvent.QUEUE_CLEARED, () => {
            if (!this.initialized || process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') return;
            void this.processQueue();
        });
        appEvents.on(AppEvent.COMMAND_UPDATED, (event: CommandEventPayload) => {
            if (!this.initialized || process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') return;
            if (event.status === 'queued' || event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled') void this.processQueue();
        });
        appEvents.on(AppEvent.PROVIDER_AUTH_CHANGED, (event) => {
            if (!this.initialized || process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') return;
            if (event.status === "ok") void this.processQueue();
        });
    }

    /** A queue kick is fire-and-forget. While the worker is terminating or
     * restarting, kicks collapse into one sent once the replacement is up. */
    async processQueue(): Promise<void> {
        if (!this.initialized) return;
        const worker = this.worker;
        if (!worker || this.watchdogTerminationReason || this.recoveryReason || this.restartInFlight) {
            this.queueKickDeferred = true;
            return;
        }
        worker.postMessage({ kind: 'processQueue', requestId: 0 } satisfies DownloadWorkerRequest);
    }

    async pause(): Promise<void> {
        await this.request('pause');
    }

    async suspend(): Promise<void> {
        await this.request('suspend');
    }

    async resume(): Promise<void> {
        await this.request('resume');
    }

    async cancelJob(commandId: number): Promise<void> {
        // When no download worker thread is alive (recovery backoff or before
        // init), cancelling directly in SQLite is safe and lets operators
        // unblock a stranded import instead of silently no-oping.
        if (!this.worker && (this.recoveryReason || !this.initialized)) {
            await withSqliteWriteGate(() => {
                const current = CommandQueueManager.get(commandId);
                if (!current || (current.status !== 'queued' && current.status !== 'started')) return;
                CommandQueueManager.cancel(commandId);
                DownloadWaitQueue.removeByCommandId(commandId);
            }, 'download:cancel-offline');
            return;
        }
        if (this.recoveryReason || this.watchdogTerminationReason) {
            throw Object.assign(new Error('Downloads are restarting; try again shortly'), { status: 503 });
        }
        await this.request('cancelJob', commandId);
    }

    isActivelyProcessingJob(commandId: number): boolean {
        return this.status.activeDownloadIds.includes(commandId) || this.status.activeImportIds.includes(commandId);
    }

    getStatus(): DownloadProcessorStatus {
        return {
            ...this.status,
            ...(this.recoveryReason ? { waitMessage: 'Downloads are restarting. Queued items will resume automatically.' } : {}),
            activeDownloadIds: [...this.status.activeDownloadIds],
            activeImportIds: [...this.status.activeImportIds],
        };
    }

    private request(kind: DownloadWorkerRequestKind, commandId?: number): Promise<void> {
        // Only initialize() may spawn the worker. Control calls before boot
        // (tests exercising the upgrader, shutdown with downloads disabled)
        // must not start a download thread — a live worker also keeps the
        // process alive, which hangs the node test runner.
        if (kind !== 'initialize' && !this.initialized) {
            return Promise.resolve();
        }
        if (kind !== 'initialize' && this.recoveryReason) {
            return Promise.reject(Object.assign(new Error('Downloads are restarting; try again shortly'), { status: 503 }));
        }

        const worker = this.ensureWorker();
        const requestId = this.nextRequestId++;
        return new Promise<void>((resolve, reject) => {
            this.pending.set(requestId, { resolve, reject });
            worker.postMessage({ kind, requestId, commandId } satisfies DownloadWorkerRequest);
        });
    }

    private ensureWorker(): Worker {
        if (this.worker) {
            return this.worker;
        }

        this.workerGeneration = randomUUID();
        const { worker, workerData } = this.spawnWorker(this.workerGeneration);
        const workerThreadId = worker.threadId;
        const mediaFileOwner = Number(workerData[MEDIA_FILE_LOCK_OWNER_KEY]) || 0;
        const diskAdmissionOwner = Number(workerData[DISK_ADMISSION_OWNER_KEY]) || 0;
        superviseDownloadProcesses(worker);
        this.workerSqliteWriteMutexOwnerToken = Number(
            workerData[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY],
        ) || 0;
        // The API server's HTTP listener keeps the process alive; the worker
        // must never be the thing pinning it (shutdown calls process.exit).
        worker.unref();
        this.worker = worker;
        this.lastWorkerMessageAt = Date.now();
        this.waitTicks.clear();

        worker.on('message', (message: DownloadWorkerToMainMessage) => {
            if (this.worker !== worker) return;
            this.lastWorkerMessageAt = Date.now();
            this.handleMessage(message);
        });
        worker.on('error', (error) => {
            console.error('[DOWNLOAD-PROCESSOR] Worker error:', error);
        });
        worker.on('exit', (code) => {
            markThreadInPlaceUndosOrphaned(workerThreadId);
            releaseExitedMediaFileOwner(mediaFileOwner);
            releaseExitedDiskAdmissionOwner(diskAdmissionOwner);
            if (this.worker !== worker) return;
            forceReleaseSqliteWriteMutexOwner(this.workerSqliteWriteMutexOwnerToken);
            this.workerSqliteWriteMutexOwnerToken = 0;
            this.worker = undefined;
            const reason = this.watchdogTerminationReason
                || `Download processor worker exited unexpectedly with code ${code}`;
            this.watchdogTerminationReason = null;
            const error = new Error(reason);
            for (const pending of this.pending.values()) {
                pending.reject(error);
            }
            this.pending.clear();

            if (this.initialized) {
                console.error(`[DOWNLOAD-PROCESSOR] ${reason}; recovering attempts before restart`);
                this.scheduleRecoverAndRestart(reason);
            }
        });

        return worker;
    }

    private spawnWorker(generation: string): { worker: Worker; workerData: Record<string, unknown> } {
        const { entry, workerData } = resolveDownloadWorkerSpawn();
        workerData[DOWNLOAD_WORKER_GENERATION_KEY] = generation;
        return { worker: new Worker(entry, { workerData }), workerData };
    }

    private scheduleRecoverAndRestart(reason: string): void {
        if (this.restartInFlight) {
            this.queuedRestartReason = reason;
            return;
        }

        const run = this.recoverAndRestart(reason);
        this.restartInFlight = run;
        const finished = () => {
            if (this.restartInFlight === run) {
                this.restartInFlight = null;
            }
            const queuedReason = this.queuedRestartReason;
            this.queuedRestartReason = null;
            if (queuedReason && this.initialized) {
                this.scheduleRecoverAndRestart(queuedReason);
            } else if (this.queueKickDeferred) {
                this.queueKickDeferred = false;
                void this.processQueue();
            }
        };
        void run.then(finished, (error) => {
            console.error('[DOWNLOAD-PROCESSOR] Unexpected restart failure:', error);
            finished();
        });
    }

    private async recoverAndRestart(reason: string): Promise<void> {
        this.recoveryReason = reason;
        this.status = {
            isPaused: this.status.isPaused,
            processing: false,
            activeDownloads: 0,
            activeDownloadIds: [],
            activeImports: 0,
            activeImportIds: [],
        };
        // A retired attempt may not go on writing while the next one starts.
        await Promise.all([...this.importRuns].map(([id, token]) => CommandWorkerPool.abortCommandAndWait(id, token, reason)));
        try {
            const result = await withSqliteWriteGate(() => recoverInterruptedDownloadAttempts(
                reason, new Date(), this.flaggedIds), 'download:recover-worker');
            this.flaggedIds = new Set();
            console.warn(`[DOWNLOAD-PROCESSOR] Worker-loss recovery: ${result.requeued} requeued, `
                + `${result.failed} failed closed, ${result.ignored} already retired`);
        } catch (error) {
            console.error('[DOWNLOAD-PROCESSOR] Could not recover interrupted attempts:', error);
            this.nextRecoveryAt = Date.now() + Math.min(60_000, 1_000 * (2 ** Math.min(this.recoveryFailures++, 6)));
            // The watchdog retries recovery after backoff. Never spawn while
            // rows are still owned by the interrupted attempt.
            return;
        }
        this.recoveryReason = null;
        this.recoveryFailures = 0;
        this.status.isPaused = getDownloadQueueControlState().isPaused;
        if (!this.initialized) return;
        try {
            await this.request('initialize');
        } catch (error) {
            console.error('[DOWNLOAD-PROCESSOR] Failed to restart download worker:', error);
            this.recoveryReason = reason;
            if (this.worker) await this.worker.terminate();
        }
    }

    private async runImport(job: ImportJob): Promise<void> {
        const { worker } = this;
        const tell = (message: ImportRunMessage) => worker?.postMessage(message);
        this.importRuns.set(job.id, job.worker_id ?? '');
        try {
            await CommandWorkerPool.run(job, {
                onProgress: (state) => tell({ kind: 'importProgress', commandId: job.id, state }),
                leaseMs: DOWNLOAD_LEASE_MS,
                heartbeatMs: DOWNLOAD_HEARTBEAT_MS,
            });
            tell({ kind: 'importSettled', commandId: job.id });
        } catch (error) {
            // The next start puts an import back that a shutdown stopped, so it must not count as failed.
            if (isPoolShutdownError(error)) return;
            // When the whole download worker restarts, its recovery puts this import back.
            if (error instanceof CommandInterruptedError && !this.recoveryReason) await this.requeueInterruptedImport(job.id, error.message);
            const { name, message } = error instanceof Error ? error : new Error(String(error));
            tell({ kind: 'importSettled', commandId: job.id, error: { name, message } });
        } finally {
            this.importRuns.delete(job.id);
        }
    }

    /** The download worker hears about the end afterwards and then finds that its attempt was retired. */
    private async requeueInterruptedImport(commandId: number, reason: string): Promise<void> {
        try {
            const errors = await FileMutationJournal.recoverPending();
            if (errors.length > 0) console.error('[DOWNLOAD-PROCESSOR] File recovery requires attention:', errors);
            const { requeued, failed } = await withSqliteWriteGate(() => recoverInterruptedDownloadAttempts(
                reason, new Date(), new Set([commandId]), true,
            ), 'download:recover-import');
            console.warn(`[DOWNLOAD-PROCESSOR] Import #${commandId} was interrupted (${reason}): ${requeued} requeued, ${failed} failed closed`);
        } catch (error) {
            console.error(`[DOWNLOAD-PROCESSOR] Could not put interrupted import #${commandId} back:`, error);
        }
    }

    private handleMessage(message: DownloadWorkerToMainMessage): void {
        switch (message.kind) {
            case 'status':
                this.status = {
                    ...message.status,
                    activeDownloadIds: message.status.activeDownloadIds ?? [],
                    activeImportIds: message.status.activeImportIds ?? [],
                };
                break;
            case 'downloadEvent':
                downloadEvents.emit(message.event, message.payload);
                break;
            case 'event':
                appEvents.emit(message.event as AppEvent, message.payload as never);
                break;
            case 'runImport':
                void this.runImport(message.job);
                break;
            case 'response': {
                const pending = this.pending.get(message.requestId);
                if (!pending) return;
                this.pending.delete(message.requestId);
                if (message.ok) {
                    pending.resolve();
                } else {
                    pending.reject(new Error(message.error));
                }
                break;
            }
        }
    }
}

// Command workers must not run their own download loop: an enqueue there
// already bridges COMMAND_ADDED to the main thread, whose proxy kicks the
// dedicated download worker. This stub keeps accidental processQueue() calls
// (e.g. the upgrader) from claiming jobs inside a command worker.
class DownloadProcessorCommandWorkerStub {
    async initialize(): Promise<void> {}

    async processQueue(): Promise<void> {}

    async pause(): Promise<void> {
        throw new Error('Download processor controls are unavailable inside command workers');
    }

    async suspend(): Promise<void> {
        throw new Error('Download processor controls are unavailable inside command workers');
    }

    async resume(): Promise<void> {
        throw new Error('Download processor controls are unavailable inside command workers');
    }

    async cancelJob(_commandId: number): Promise<void> {
        throw new Error('Download processor controls are unavailable inside command workers');
    }

    isActivelyProcessingJob(_commandId: number): boolean {
        return false;
    }

    getStatus(): DownloadProcessorStatus {
        return {
            isPaused: false,
            processing: false,
            activeDownloads: 0,
            activeDownloadIds: [],
            activeImports: 0,
            activeImportIds: [],
        };
    }
}

const isDownloadWorkerThread = !isMainThread
    && (workerData as Record<string, unknown> | null)?.[DOWNLOAD_WORKER_MARKER] === true;

export const downloadProcessor = isMainThread
    ? new DownloadProcessorWorkerProxy()
    : isDownloadWorkerThread
        ? new DownloadProcessor()
        : new DownloadProcessorCommandWorkerStub();
import { mediaFileLockWorkerData, MEDIA_FILE_LOCK_OWNER_KEY, releaseExitedMediaFileOwner } from "../mediafiles/media-file-lock.js";
import { diskAdmissionSnapshot, diskAdmissionWorkerData, DISK_ADMISSION_OWNER_KEY, releaseExitedDiskAdmissionOwner } from "../commands/disk-admission.js";
import { markThreadInPlaceUndosOrphaned } from "../mediafiles/in-place-tag-undo.js";
