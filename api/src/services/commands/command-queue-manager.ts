import { CommandPriority, CommandTrigger } from "./command-trigger.js";
import { commandDiskScope } from "./command-registry.js";
import { CommandManager } from "./command.js";
import { FileMutationJournal } from "../mediafiles/file-mutation-journal.js";
import { db, isSqliteWriteGateContended, withSqliteWriteGate } from "../../database.js";
import { describeSqliteWriter, SLOW_SQLITE_WRITE_WAIT_MS } from "../../database/sqlite-write-mutex.js";
import { providerRequestState } from "../providers/provider-request-state.js";
import { CommandWorkerPool } from "./worker/command-worker-pool.js";
import { recordRootScanCompletion } from "./root-scan-schedule.js";
import { isBackgroundWorkPaused } from "./runtime-control.js";
import type { AlbumVideoCoverRequest } from "../mediafiles/organizer.js";
import type {
    CommandBodyCommon,
    EnrichImportedFilesCommand,
    ImportDownloadCommand,
    ImportProviderArtistsCommand,
    RefreshArtistCommand,
} from "./command-bodies.js";
import {
    CommandNames,
    DOWNLOAD_COMMAND_NAMES,
    DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
    NON_DOWNLOAD_COMMAND_NAMES,
    isDownloadJobType,
    type CommandName,
} from "./command-names.js";
import type { CommandBodyMap, CommandModel, CommandStatus } from "./command-model.js";
import {
    buildDurableQueueOrderClause,
    buildExecutionOrderClause,
    buildHistoryOrderClause,
    buildLiveActivityOrderClause,
    buildTriggerRankExpression,
    buildTypeInClause,
    hydrateJobRow,
    parseSqliteDate,
    safeParsePayload,
} from "./command-ordering.js";

// The command vocabulary, persisted model, and ordering helpers were split into
// command-names.ts / command-model.ts / command-ordering.ts. Re-export them so
// existing `from "./command-queue.js"` imports keep working unchanged.
export {
    CommandNames,
    DOWNLOAD_COMMAND_NAMES,
    DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
    ARTIST_WORKFLOW_COMMAND_NAMES,
    NON_DOWNLOAD_COMMAND_NAMES,
    isDownloadJobType,
    isDownloadOrImportJobType,
    isCommandName,
} from "./command-names.js";
export type { CommandName } from "./command-names.js";
export type {
    CommandStatus,
    CommandBodyMap,
    AnyCommandBody,
    CommandModelOf,
    CommandModel,
} from "./command-model.js";
export {
    compareJobsByExecutionOrder,
    compareJobsByDurableQueueOrder,
    sortJobsByExecutionOrder,
} from "./command-ordering.js";

import { appEvents, AppEvent, CommandEventPayload } from "./app-events.js";
import {
    FILE_CHECKPOINT_COMMAND_STALL_LIMIT,
    FILE_CHECKPOINT_COMMAND_STALL_REASON,
    FILE_CHECKPOINT_RESUME_PHASE,
    fileCheckpointCommandStallError,
    isProgressResumableMaintenanceCommand,
    nextFileCheckpointResumeCount,
} from "./command-liveness-policy.js";

const QUEUE_RANK_STEP = 1024;
const QUEUE_REBALANCE_WINDOW = 64;
export const RETAG_FILES_COALESCE_MAX_IDS = 2000;
export const ENRICH_COALESCE_MAX_FILES = 250;

const ALLOWED_ENRICH_COALESCE_KEYS = new Set([
    "title",
    "fileIds",
    "provider",
    "albumProviderIds",
    "trackProviderIds",
    "albumVideoCover",
    "albumVideoCovers",
]);

function isValidAlbumVideoCoverRequest(value: unknown): value is AlbumVideoCoverRequest {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const req = value as Record<string, unknown>;
    return typeof req.artistId === "string"
        && (req.libraryId === null || (typeof req.libraryId === "number" && Number.isSafeInteger(req.libraryId)))
        && typeof req.albumId === "string"
        && typeof req.albumDir === "string" && req.albumDir.trim().length > 0
        && typeof req.libraryRoot === "string"
        && (req.storedVideoCover === null || typeof req.storedVideoCover === "string")
        && typeof req.provider === "string" && req.provider.trim().length > 0
        && typeof req.providerAlbumId === "string" && req.providerAlbumId.trim().length > 0
        && (req.releaseGroupMbid === null || typeof req.releaseGroupMbid === "string")
        && (req.releaseMbid === null || typeof req.releaseMbid === "string");
}

function albumVideoCoverKey(request: AlbumVideoCoverRequest): string {
    return JSON.stringify([
        request.provider.trim(),
        request.providerAlbumId.trim(),
        request.albumDir.trim(),
    ]);
}

function collectAlbumVideoCovers(payload: {
    albumVideoCover?: unknown;
    albumVideoCovers?: unknown;
}): AlbumVideoCoverRequest[] {
    const raw: unknown[] = [];
    if (payload.albumVideoCover != null) raw.push(payload.albumVideoCover);
    if (Array.isArray(payload.albumVideoCovers)) raw.push(...payload.albumVideoCovers);
    const seen = new Set<string>();
    const deduped: AlbumVideoCoverRequest[] = [];
    for (const entry of raw) {
        if (!isValidAlbumVideoCoverRequest(entry)) continue;
        const key = albumVideoCoverKey(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(entry);
    }
    return deduped;
}

function mergeAlbumVideoCovers(
    existing: readonly AlbumVideoCoverRequest[],
    incoming: readonly AlbumVideoCoverRequest[],
): AlbumVideoCoverRequest[] {
    const seen = new Set<string>();
    const merged: AlbumVideoCoverRequest[] = [];
    for (const entry of [...existing, ...incoming]) {
        const key = albumVideoCoverKey(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(entry);
    }
    return merged;
}

function videoCoverKeysEqual(
    left: readonly AlbumVideoCoverRequest[],
    right: readonly AlbumVideoCoverRequest[],
): boolean {
    if (left.length !== right.length) return false;
    return left.every((entry, index) => albumVideoCoverKey(entry) === albumVideoCoverKey(right[index]));
}

function normalizePositiveIntegerIds(ids: readonly unknown[]): number[] {
    return Array.from(new Set(
        ids
            .map((id) => Number(id))
            .filter((id) => Number.isSafeInteger(id) && id > 0),
    ));
}

function normalizeStringIds(ids: readonly unknown[] | undefined): string[] {
    if (!Array.isArray(ids)) return [];
    return Array.from(new Set(
        ids
            .filter((id): id is string => typeof id === "string")
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
    ));
}

function isIdsOnlyRetagFilesPayload(payload: Record<string, unknown>): boolean {
    if (!Array.isArray(payload.ids)) return false;
    for (const [key, value] of Object.entries(payload)) {
        if (key === "ids") continue;
        if (value === undefined || value === null || value === false || value === "") continue;
        return false;
    }
    return true;
}

function isCoalesceableEnrichImportedFilesPayload(payload: Record<string, unknown>): boolean {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    if (typeof payload.provider !== "string") return false;
    if (payload.albumVideoCover !== undefined && payload.albumVideoCover !== null && !isValidAlbumVideoCoverRequest(payload.albumVideoCover)) {
        return false;
    }
    if (
        payload.albumVideoCovers !== undefined
        && payload.albumVideoCovers !== null
        && (!Array.isArray(payload.albumVideoCovers) || payload.albumVideoCovers.some((item) => !isValidAlbumVideoCoverRequest(item)))
    ) {
        return false;
    }
    if (!Array.isArray(payload.fileIds)) return false;
    if (payload.fileIds.some((id) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)) {
        return false;
    }
    const hasVideoCover = payload.albumVideoCover != null
        || (Array.isArray(payload.albumVideoCovers) && payload.albumVideoCovers.length > 0);
    if (payload.fileIds.length === 0 && !hasVideoCover) return false;
    if (
        payload.albumProviderIds !== undefined
        && (!Array.isArray(payload.albumProviderIds) || payload.albumProviderIds.some((id) => typeof id !== "string"))
    ) {
        return false;
    }
    if (
        payload.trackProviderIds !== undefined
        && (!Array.isArray(payload.trackProviderIds) || payload.trackProviderIds.some((id) => typeof id !== "string"))
    ) {
        return false;
    }
    for (const [key, value] of Object.entries(payload)) {
        if (ALLOWED_ENRICH_COALESCE_KEYS.has(key)) continue;
        if (value === undefined || value === null || value === false || value === "") continue;
        return false;
    }
    return true;
}

function stringArraysEqual(left: readonly unknown[] | undefined, right: readonly string[]): boolean {
    if (!Array.isArray(left) || left.length !== right.length) return false;
    return left.every((value, index) => value === right[index]);
}

function numberArraysEqual(left: readonly unknown[] | undefined, right: readonly number[]): boolean {
    if (!Array.isArray(left) || left.length !== right.length) return false;
    return left.every((value, index) => value === right[index]);
}

type QueueRankRow = {
    id: number;
    queue_order: number | null;
};

function usesDurableDownloadOrder(types: readonly CommandName[]): boolean {
    return types.length > 0
        && types.every((type) => DOWNLOAD_OR_IMPORT_COMMAND_NAMES.includes(
            type as (typeof DOWNLOAD_OR_IMPORT_COMMAND_NAMES)[number],
        ));
}

function allocateFractionalQueueRanks(
    previousRank: number | null,
    nextRank: number | null,
    count: number,
): number[] | null {
    if (count <= 0) return [];

    if (previousRank == null && nextRank == null) {
        return Array.from({ length: count }, (_, index) => QUEUE_RANK_STEP * (index + 1));
    }

    if (previousRank == null && nextRank != null) {
        const first = nextRank - (QUEUE_RANK_STEP * count);
        const ranks = Array.from({ length: count }, (_, index) => first + (QUEUE_RANK_STEP * index));
        return ranks.every((rank) => Number.isFinite(rank) && rank < nextRank) ? ranks : null;
    }

    if (previousRank != null && nextRank == null) {
        const ranks = Array.from({ length: count }, (_, index) => previousRank + (QUEUE_RANK_STEP * (index + 1)));
        return ranks.every((rank) => Number.isFinite(rank) && rank > previousRank) ? ranks : null;
    }

    const previous = previousRank as number;
    const next = nextRank as number;
    const step = (next - previous) / (count + 1);
    if (!Number.isFinite(step) || step <= 0) return null;

    const ranks = Array.from({ length: count }, (_, index) => previous + (step * (index + 1)));
    let last = previous;
    for (const rank of ranks) {
        if (!Number.isFinite(rank) || rank <= last || rank >= next) return null;
        last = rank;
    }
    return ranks;
}

function allocateLiveSafeDownloadQueueRanks(
    previousQueuedRank: number | null,
    nextQueuedRank: number | null,
    count: number,
): number[] | null {
    const startedRows = db.prepare(`
        SELECT queue_order
        FROM commands
        WHERE status = 'started'
          AND name IN (${buildTypeInClause(DOWNLOAD_COMMAND_NAMES)})
          AND queue_order IS NOT NULL
          AND (? IS NULL OR queue_order > ?)
          AND (? IS NULL OR queue_order < ?)
        ORDER BY queue_order ASC, id ASC
    `).all(
        ...DOWNLOAD_COMMAND_NAMES,
        previousQueuedRank,
        previousQueuedRank,
        nextQueuedRank,
        nextQueuedRank,
    ) as Array<{ queue_order: number }>;

    if (previousQueuedRank == null && nextQueuedRank == null) {
        const lastStartedRank = startedRows.at(-1)?.queue_order ?? null;
        return allocateFractionalQueueRanks(lastStartedRank, null, count);
    }

    if (previousQueuedRank == null) {
        const firstOccupiedRank = startedRows[0]?.queue_order ?? nextQueuedRank;
        return allocateFractionalQueueRanks(null, firstOccupiedRank, count);
    }

    if (nextQueuedRank == null) {
        const lastOccupiedRank = startedRows.at(-1)?.queue_order ?? previousQueuedRank;
        return allocateFractionalQueueRanks(lastOccupiedRank, null, count);
    }

    let leftRank = previousQueuedRank;
    for (const rightRank of [
        ...startedRows.map((row) => row.queue_order),
        nextQueuedRank,
    ]) {
        const ranks = allocateFractionalQueueRanks(leftRank, rightRank, count);
        if (ranks) return ranks;
        leftRank = rightRank;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Throttled COMMAND_UPDATED emission (debounced broadcast)
// ---------------------------------------------------------------------------
// Structural status changes (processing, completed, failed, cancelled) emit
// immediately. Progress / description-only updates are coalesced so that at
// most one COMMAND_UPDATED is emitted per job per second.
const COMMAND_UPDATE_THROTTLE_MS = 1000;
const commandUpdateBuffer = new Map<number, { payload: CommandEventPayload; timer: ReturnType<typeof setTimeout> }>();
const TERMINAL_COMMAND_STATUSES = new Set<CommandStatus>(["completed", "failed", "cancelled"]);

/**
 * Emit COMMAND_UPDATED for progress/description changes at most once per second
 * per job.  The first call for a given job emits immediately; subsequent calls
 * within the throttle window are coalesced and flushed when the timer fires.
 */
function emitThrottledCommandUpdate(payload: CommandEventPayload): void {
    const existing = commandUpdateBuffer.get(payload.id);
    if (existing) {
        // Already have a pending timer — just update the buffered payload
        existing.payload = payload;
        return;
    }

    // First call for this job — emit immediately, then start throttle window
    appEvents.emit(AppEvent.COMMAND_UPDATED, payload);
    const timer = setTimeout(() => {
        const buffered = commandUpdateBuffer.get(payload.id);
        commandUpdateBuffer.delete(payload.id);
        if (buffered) {
            appEvents.emit(AppEvent.COMMAND_UPDATED, buffered.payload);
        }
    }, COMMAND_UPDATE_THROTTLE_MS);
    if (timer.unref) timer.unref();
    commandUpdateBuffer.set(payload.id, { payload, timer });
}

/** Flush and clear any pending throttled update for a job (used before
 *  structural events that must not be preceded by a stale progress update). */
function clearCommandUpdateThrottle(commandId: number): void {
    const existing = commandUpdateBuffer.get(commandId);
    if (existing) {
        clearTimeout(existing.timer);
        commandUpdateBuffer.delete(commandId);
    }
}

interface CommandOverlay {
    workerId?: string;
    progress?: number | null;
    progressCurrent?: number | null;
    progressTotal?: number | null;
    progressPhase?: string | null;
    blockedReason?: string | null;
    payloadPatch?: Partial<CommandBodyCommon>;
    lastProgressAt?: string;
    lastWrittenAt: number;
    pendingTimer?: NodeJS.Timeout;
    pendingFlush?: Promise<void>;
}

const COMMAND_PERSIST_THROTTLE_MS = 5000;
const commandOverlays = new Map<number, CommandOverlay>();

function applyOverlay(job: CommandModel | null): CommandModel | null {
    if (!job) return null;
    const overlay = commandOverlays.get(job.id);
    if (!overlay || TERMINAL_COMMAND_STATUSES.has(job.status)
        || (overlay.workerId && (job.status !== "started" || job.worker_id !== overlay.workerId))) return job;
    return {
        ...job,
        progress: overlay.progress !== undefined && overlay.progress !== null ? overlay.progress : job.progress,
        progress_current: overlay.progressCurrent !== undefined && overlay.progressCurrent !== null ? overlay.progressCurrent : job.progress_current,
        progress_total: overlay.progressTotal !== undefined && overlay.progressTotal !== null ? overlay.progressTotal : job.progress_total,
        progress_phase: overlay.progressPhase !== undefined ? overlay.progressPhase : job.progress_phase,
        blocked_reason: overlay.blockedReason !== undefined ? overlay.blockedReason : job.blocked_reason,
        last_progress_at: overlay.lastProgressAt ?? job.last_progress_at,
        payload: (overlay.payloadPatch ? { ...job.payload, ...overlay.payloadPatch } : job.payload) as any,
    };
}

function clearCommandOverlay(commandId: number): void {
    const overlay = commandOverlays.get(commandId);
    if (overlay) {
        if (overlay.pendingTimer) clearTimeout(overlay.pendingTimer);
        commandOverlays.delete(commandId);
    }
}

function buildPayloadPatchSql(payloadPatch: Record<string, unknown>): { sql: string; params: unknown[] } | null {
    const entries = Object.entries(payloadPatch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return null;
    const args: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of entries) {
        if (!/^[A-Za-z0-9_]+$/.test(key)) {
            throw new Error(`Invalid command payload patch key: ${key}`);
        }
        args.push(`'$."${key}"', json(?)`);
        params.push(JSON.stringify(value));
    }
    return {
        sql: `payload = json_set(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, ${args.join(", ")})`,
        params,
    };
}

function flushCommandOverlay(id: number, workerId?: string): void {
    const overlay = commandOverlays.get(id);
    if (!overlay || overlay.workerId !== workerId) return;
    if (overlay.pendingTimer) {
        clearTimeout(overlay.pendingTimer);
        overlay.pendingTimer = undefined;
    }

    const updates: string[] = ["updated_at = CURRENT_TIMESTAMP"];
    const params: unknown[] = [];

    if (overlay.progress !== undefined && overlay.progress !== null) {
        updates.push("progress = ?");
        params.push(overlay.progress);
        updates.push("progress_current = ?");
        params.push(overlay.progressCurrent ?? overlay.progress);
        if (overlay.progressTotal !== undefined && overlay.progressTotal !== null) {
            updates.push("progress_total = ?");
            params.push(overlay.progressTotal);
        } else {
            updates.push("progress_total = COALESCE(progress_total, 100)");
        }
        updates.push("last_progress_at = CURRENT_TIMESTAMP");
    }

    if (overlay.progressPhase !== undefined) {
        updates.push("progress_phase = ?");
        params.push(overlay.progressPhase);
    }
    if (overlay.blockedReason !== undefined) {
        updates.push("blocked_reason = ?");
        params.push(overlay.blockedReason);
    }
    if (overlay.payloadPatch) {
        const patched = buildPayloadPatchSql(overlay.payloadPatch as Record<string, unknown>);
        if (patched) {
            updates.push(patched.sql);
            params.push(...patched.params);
        }
    }

    if (updates.length > 1) {
        params.push(id);
        let ownershipClause = " AND status NOT IN ('completed', 'failed', 'cancelled')";
        if (workerId) {
            ownershipClause = " AND status = 'started' AND worker_id = ?";
            params.push(workerId);
        }
        db.prepare(`UPDATE commands SET ${updates.join(", ")} WHERE id = ?${ownershipClause}`).run(...params);
    }
    overlay.lastWrittenAt = Date.now();
}

function scheduleCommandOverlay(id: number, overlay: CommandOverlay): void {
    if (overlay.pendingTimer || overlay.pendingFlush) return;
    const delay = Math.max(0, COMMAND_PERSIST_THROTTLE_MS - (Date.now() - overlay.lastWrittenAt));
    overlay.pendingTimer = setTimeout(() => {
        overlay.pendingTimer = undefined;
        overlay.pendingFlush = withSqliteWriteGate(() => {
            if (commandOverlays.get(id) === overlay) flushCommandOverlay(id, overlay.workerId);
        }, "command:overlay-flush").catch(error => {
            console.warn(`[CommandQueue] Progress checkpoint failed for command #${id}:`, error);
            overlay.lastWrittenAt = Date.now();
            // Keep the latest snapshot and retry after the normal interval.
            overlay.pendingFlush = undefined;
            if (commandOverlays.get(id) === overlay) scheduleCommandOverlay(id, overlay);
        }).finally(() => { overlay.pendingFlush = undefined; });
    }, delay);
    overlay.pendingTimer.unref();
}

function getDownloadContentType(type: string, payload: CommandBodyCommon): string | null {
    if (type === CommandNames.DownloadTrack) return "track";
    if (type === CommandNames.DownloadVideo) return "video";
    if (type === CommandNames.DownloadAlbum) return "album";
    if (type === CommandNames.ImportDownload) {
        const payloadType = String((payload as Partial<ImportDownloadCommand>).type || "").trim();
        return payloadType || null;
    }
    return null;
}

function findActiveImportForDownload(type: CommandName, payload: CommandBodyCommon, refId?: string): number | null {
    if (!refId || !isDownloadJobType(type)) return null;

    const incomingType = getDownloadContentType(type, payload);
    if (!incomingType) return null;

    const rows = db.prepare(`
        SELECT id, payload
        FROM commands
        WHERE name = ? AND ref_id = ? AND status IN ('queued', 'started')
        ORDER BY created_at ASC, id ASC
    `).all(CommandNames.ImportDownload, refId) as Array<{ id: number; payload: unknown }>;

    for (const row of rows) {
        const existingPayload = safeParsePayload(row.payload, row.id);
        if (getDownloadContentType(CommandNames.ImportDownload, existingPayload) === incomingType) {
            return row.id;
        }
    }

    return null;
}

function normalizeRefreshArtistPayload(
    payload: Partial<RefreshArtistCommand>,
): RefreshArtistCommand {
    const hydrateAlbumTracks = Boolean(payload.hydrateAlbumTracks ?? payload.monitorAlbums);
    const hydrateCatalog = payload.hydrateCatalog ?? true;
    const scanLibrary = payload.scanLibrary
        ?? (payload.workflow === "refresh-scan"
            || payload.workflow === "monitoring-intake");
    return {
        artistId: String(payload.artistId ?? ""),
        artistName: String(payload.artistName ?? ""),
        workflow: payload.workflow ?? "metadata-refresh",
        monitorArtist: Boolean(payload.monitorArtist),
        monitorAlbums: hydrateAlbumTracks,
        hydrateCatalog: Boolean(hydrateCatalog),
        hydrateAlbumTracks,
        scanLibrary: Boolean(scanLibrary),
        forceUpdate: Boolean(payload.forceUpdate),
        monitoringCycle: payload.monitoringCycle,
    };
}

function areEquivalentRefreshArtistPayloads(
    left: RefreshArtistCommand,
    right: RefreshArtistCommand,
): boolean {
    return left.artistId === right.artistId
        && left.monitorArtist === right.monitorArtist
        && left.hydrateCatalog === right.hydrateCatalog
        && left.hydrateAlbumTracks === right.hydrateAlbumTracks
        && left.scanLibrary === right.scanLibrary
        && left.forceUpdate === right.forceUpdate;
}

function findActiveProviderArtistImport(payload: Partial<ImportProviderArtistsCommand>): { id: number; priority: number; status: CommandStatus } | null {
    const providerId = String(payload.providerId || "").trim();
    const category = String(payload.importCategory || "followed-artists").trim();
    const listId = String(payload.importListId || "").trim();

    const rows = db.prepare(`
        SELECT id, payload, priority, status FROM commands
        WHERE name = ? AND status IN('queued', 'started')
    `).all(CommandNames.ImportProviderArtists) as Array<{ id: number; payload: unknown; priority: number; status: CommandStatus }>;

    for (const existing of rows) {
        const existingPayload = safeParsePayload(existing.payload, existing.id) as Partial<ImportProviderArtistsCommand>;
        const existingProviderId = String(existingPayload.providerId || "").trim();
        const existingCategory = String(existingPayload.importCategory || "followed-artists").trim();
        const existingListId = String(existingPayload.importListId || "").trim();

        if (
            existingProviderId === providerId
            && existingCategory === category
            && existingListId === listId
        ) {
            return { id: existing.id, priority: Number(existing.priority) || 0, status: existing.status };
        }
    }

    return null;
}

export type CommandLeaseRecoveryOutcome = "requeued" | "failed" | "not-owner";

export interface CommandLeaseRecoveryResult {
    outcome: CommandLeaseRecoveryOutcome;
    attempt: number;
    retryAfter: string | null;
}

export interface StaleCommandLease {
    id: number;
    name: CommandName;
    workerId: string;
    attempt: number;
    reason: "lease expired" | "progress stopped";
    heartbeatAt: string | null;
    lastProgressAt: string | null;
    leaseExpiresAt: string | null;
}

export interface CommandLeaseMetrics {
    started: number;
    expiredLeases: number;
    retryScheduled: number;
    noProgress: number;
    oldestHeartbeatAgeMs: number | null;
    oldestEligibleQueuedAgeMs: number | null;
}

function leaseTimestamp(value: Date): string {
    return value.toISOString();
}

function leaseExpiry(now: Date, leaseMs: number): string {
    return leaseTimestamp(new Date(now.getTime() + Math.max(1, leaseMs)));
}

export class CommandQueueManager {
    /**
     * Add a job to the queue
     */
    static push<T extends CommandName>(
        type: T,
        payload: CommandBodyMap[T],
        refId?: string,
        priority: number = 0,
        trigger: number = CommandTrigger.Unspecified,
        queueOrder?: number | null,
    ): number {
        // Validate download jobs have valid providerId
        if (isDownloadJobType(type)) {
            const providerId = payload?.providerId || refId;
            if (!providerId || providerId === 'undefined' || providerId === 'null') {
                console.warn(`[TaskQueue] Rejecting ${type} job with invalid providerId: `, payload);
                return -1; // Return invalid ID to indicate rejection
            }
        }

        if (type === CommandNames.ImportProviderArtists) {
            const activeImport = findActiveProviderArtistImport(payload as ImportProviderArtistsCommand);
            if (activeImport !== null) {
                if (activeImport.status === "queued" && priority > activeImport.priority) {
                    db.prepare(`
                        UPDATE commands
                        SET priority = ?, trigger = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ? AND status = 'queued'
                    `).run(priority, trigger, activeImport.id);
                }
                console.log(`[TaskQueue] ${type} already exists with equivalent source selection, skipping duplicate.`);
                return activeImport.id;
            }
        }

	        // Enforce uniqueness for active jobs if refId is provided
	        if (refId) {
	            const activeImportId = findActiveImportForDownload(type, payload as CommandBodyCommon, refId);
	            if (activeImportId !== null) {
	                console.log(`[TaskQueue] Import for ${type} ${refId} is already pending or processing, skipping duplicate download.`);
	                return activeImportId;
	            }

	            if (type === CommandNames.RefreshArtist) {
	                const incomingPayload = normalizeRefreshArtistPayload(payload as RefreshArtistCommand);
                const existingRefreshJobs = db.prepare(`
                    SELECT id, payload FROM commands
                    WHERE name = ? AND ref_id = ? AND status IN('queued', 'started')
                `).all(type, refId) as Array<{ id: number; payload: unknown }>;

                // Command equality: dedupe by equivalent command body, not just artist ref.
                for (const existing of existingRefreshJobs) {
                    const existingPayload = normalizeRefreshArtistPayload(
                        safeParsePayload(existing.payload, existing.id) as Partial<RefreshArtistCommand>,
                    );

                    if (areEquivalentRefreshArtistPayloads(existingPayload, incomingPayload)) {
                        console.log(`[TaskQueue] Job ${type} for ${refId} already exists with equivalent payload, skipping duplicate.`);
                        return existing.id;
                    }
                }
            } else {
                // A started curation may have read the facts this one is asked for.
                const existing = db.prepare(`
                    SELECT id FROM commands
                    WHERE name = ? AND ref_id = ? AND status IN('queued'${type === CommandNames.CurateArtist ? "" : ", 'started'"})
                `).get(type, refId) as { id: number } | undefined;

                if (existing) {
                    console.log(`[TaskQueue] Job ${type} for ${refId} already exists, skipping duplicate.`);
                    return existing.id;
                }
            }
        }

        const normalizedQueueOrder = typeof queueOrder === "number" && Number.isFinite(queueOrder)
            ? queueOrder
            : null;
        const insertQueuedCommand = db.transaction(() => {
            // Insert first to acquire SQLite's write lock before inspecting the
            // queue. A concurrent enqueue, claim, or reorder therefore lands
            // wholly before or wholly after this rank allocation.
            const info = db.prepare(`
                INSERT INTO commands(
                    name, ref_id, payload, priority, trigger, queue_order,
                    status, created_at, updated_at
                )
                VALUES(?, ?, ?, ?, ?, NULL, 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            `).run(type, refId || null, JSON.stringify(payload), priority, trigger);
            const newId = Number(info.lastInsertRowid);

            let allocatedQueueOrder = normalizedQueueOrder;
            if (allocatedQueueOrder == null && isDownloadJobType(type)) {
                const downloadTypeClause = buildTypeInClause(DOWNLOAD_COMMAND_NAMES);
                const triggerRank = buildTriggerRankExpression();
                const higherOrEqualTail = db.prepare(`
                    SELECT id, queue_order
                    FROM commands
                    WHERE id <> ?
                      AND status = 'queued'
                      AND name IN (${downloadTypeClause})
                      AND queue_order IS NOT NULL
                      AND (
                        priority > ?
                        OR (
                          priority = ?
                          AND ${triggerRank} >=
                            CASE
                              WHEN ? = ${CommandTrigger.Manual} THEN 2
                              WHEN ? = ${CommandTrigger.Scheduled} THEN 1
                              ELSE 0
                            END
                        )
                      )
                    ORDER BY queue_order DESC, id DESC
                    LIMIT 1
                `).get(
                    newId,
                    ...DOWNLOAD_COMMAND_NAMES,
                    priority,
                    priority,
                    trigger,
                    trigger,
                ) as { id: number; queue_order?: number | null } | undefined;

                const previousRank = higherOrEqualTail?.queue_order ?? null;
                const nextRow = previousRank == null
                    ? db.prepare(`
                        SELECT id, queue_order
                        FROM commands
                        WHERE id <> ?
                          AND status = 'queued'
                          AND name IN (${downloadTypeClause})
                          AND queue_order IS NOT NULL
                        ORDER BY queue_order ASC, id ASC
                        LIMIT 1
                    `).get(newId, ...DOWNLOAD_COMMAND_NAMES) as { id: number; queue_order?: number | null } | undefined
                    : db.prepare(`
                        SELECT id, queue_order
                        FROM commands
                        WHERE id <> ?
                          AND status = 'queued'
                          AND name IN (${downloadTypeClause})
                          AND queue_order > ?
                        ORDER BY queue_order ASC, id ASC
                        LIMIT 1
                    `).get(newId, ...DOWNLOAD_COMMAND_NAMES, previousRank) as { id: number; queue_order?: number | null } | undefined;
                allocatedQueueOrder = allocateLiveSafeDownloadQueueRanks(
                    previousRank,
                    nextRow?.queue_order ?? null,
                    1,
                )?.[0] ?? null;
                if (allocatedQueueOrder == null && nextRow) {
                    const tail = db.prepare(`
                        SELECT MAX(queue_order) AS queue_order
                        FROM commands
                        WHERE id <> ?
                          AND status = 'queued'
                          AND name IN (${downloadTypeClause})
                    `).get(newId, ...DOWNLOAD_COMMAND_NAMES) as { queue_order?: number | null } | undefined;
                    allocatedQueueOrder = (tail?.queue_order ?? 0) + QUEUE_RANK_STEP;
                    db.prepare(`
                        UPDATE commands
                        SET queue_order = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                    `).run(allocatedQueueOrder, newId);
                    return { newId, reorderBeforeJobId: nextRow.id };
                }
            }

            if (allocatedQueueOrder == null) {
                allocatedQueueOrder = newId * QUEUE_RANK_STEP;
            }

            db.prepare(`
                UPDATE commands
                SET queue_order = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(allocatedQueueOrder, newId);
            return { newId, reorderBeforeJobId: null as number | null };
        });

        const insertion = insertQueuedCommand();
        const newId = insertion.newId;
        if (insertion.reorderBeforeJobId != null) {
            this.reorderPendingJobs([newId], {
                beforeJobId: insertion.reorderBeforeJobId,
                types: DOWNLOAD_COMMAND_NAMES,
            });
        }
        appEvents.emit(AppEvent.COMMAND_ADDED, { id: newId, type, status: 'queued', progress: 0, payload } as CommandEventPayload);
        return newId;
    }

    /**
     * Enqueue an ids-only RetagFiles command, coalescing into an existing
     * queued ids-only batch when it fits under RETAG_FILES_COALESCE_MAX_IDS.
     * Never mutates a started command or a scoped/optioned RetagFiles row.
     */
    static enqueueOrCoalesceRetagFiles(
        ids: readonly number[],
        dedupKey?: string,
    ): number {
        const uniqueIds = normalizePositiveIntegerIds(ids);
        if (uniqueIds.length === 0) return -1;

        const mergeIntoQueued = db.transaction((): { id: number; payload: Record<string, unknown> | null } | { activeId: number } | null => {
            if (dedupKey) {
                const activeSameRef = db.prepare(`
                    SELECT id FROM commands
                    WHERE name = ? AND ref_id = ? AND status = 'started'
                `).get(CommandNames.RetagFiles, dedupKey) as { id: number } | undefined;
                if (activeSameRef) return { activeId: activeSameRef.id };
            }

            const queuedRows = db.prepare(`
                SELECT id, payload
                FROM commands
                WHERE name = ? AND status = 'queued'
                ORDER BY created_at DESC, id DESC
            `).all(CommandNames.RetagFiles) as Array<{ id: number; payload: unknown }>;

            for (const row of queuedRows) {
                const existingPayload = safeParsePayload(row.payload, row.id) as Record<string, unknown>;
                if (!isIdsOnlyRetagFilesPayload(existingPayload)) continue;
                const rawExistingIds = existingPayload.ids as unknown[];
                const existingIds = normalizePositiveIntegerIds(rawExistingIds);
                if (existingIds.length === 0 && rawExistingIds.length > 0) continue;
                if (rawExistingIds.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) continue;

                const mergedSet = new Set(existingIds);
                for (const id of uniqueIds) mergedSet.add(id);
                if (mergedSet.size > RETAG_FILES_COALESCE_MAX_IDS) continue;
                if (mergedSet.size === existingIds.length) {
                    return { id: row.id, payload: null };
                }

                const nextPayload = { ...existingPayload, ids: Array.from(mergedSet) };
                const updated = db.prepare(`
                    UPDATE commands
                    SET payload = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'queued'
                `).run(JSON.stringify(nextPayload), row.id);
                if (updated.changes === 1) {
                    return { id: row.id, payload: nextPayload };
                }
            }

            return null;
        });

        const outcome = mergeIntoQueued();
        if (outcome && "activeId" in outcome) return outcome.activeId;
        if (outcome) {
            if (outcome.payload) {
                appEvents.emit(AppEvent.COMMAND_UPDATED, {
                    id: outcome.id,
                    type: CommandNames.RetagFiles,
                    status: "queued",
                    progress: 0,
                    payload: outcome.payload,
                } as CommandEventPayload);
            }
            return outcome.id;
        }

        return this.push(CommandNames.RetagFiles, { ids: uniqueIds }, dedupKey);
    }

    /**
     * Collapse fragmented queued ids-only RetagFiles rows into bounded
     * <= RETAG_FILES_COALESCE_MAX_IDS survivor rows in one transaction.
     * Never touches started, scoped/optioned, or malformed rows.
     */
    static coalesceQueuedRetagFiles(): { collapsed: number; survivors: number } {
        const coalesce = db.transaction(() => {
            const queuedRows = db.prepare(`
                SELECT id, payload, progress
                FROM commands
                WHERE name = ? AND status = 'queued'
                ORDER BY id ASC
            `).all(CommandNames.RetagFiles) as Array<{ id: number; payload: unknown; progress: number | null }>;

            const eligible: Array<{
                id: number;
                progress: number;
                payload: Record<string, unknown>;
                rawIds: number[];
            }> = [];
            const uniqueIdSet = new Set<number>();

            for (const row of queuedRows) {
                const existingPayload = safeParsePayload(row.payload, row.id) as Record<string, unknown>;
                if (!isIdsOnlyRetagFilesPayload(existingPayload)) continue;
                const rawIds = existingPayload.ids as unknown[];
                if (rawIds.some((id) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)) continue;
                const ids = normalizePositiveIntegerIds(rawIds);
                if (ids.length === 0) continue;
                eligible.push({
                    id: row.id,
                    progress: Number(row.progress) || 0,
                    payload: existingPayload,
                    rawIds: rawIds as number[],
                });
                for (const id of ids) uniqueIdSet.add(id);
            }

            if (eligible.length <= 1) {
                return { collapsed: 0, survivors: eligible.length, updated: [] as Array<{ id: number; progress: number; payload: Record<string, unknown> }> };
            }

            const uniqueIds = Array.from(uniqueIdSet);
            const chunks: number[][] = [];
            for (let offset = 0; offset < uniqueIds.length; offset += RETAG_FILES_COALESCE_MAX_IDS) {
                chunks.push(uniqueIds.slice(offset, offset + RETAG_FILES_COALESCE_MAX_IDS));
            }
            if (chunks.length > eligible.length) {
                return { collapsed: 0, survivors: eligible.length, updated: [] as Array<{ id: number; progress: number; payload: Record<string, unknown> }> };
            }

            const updateSurvivor = db.prepare(`
                UPDATE commands
                SET payload = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'queued'
            `);
            const deleteAbsorbed = db.prepare(`
                DELETE FROM commands
                WHERE id = ? AND status = 'queued'
            `);

            const updated: Array<{ id: number; progress: number; payload: Record<string, unknown> }> = [];
            for (let index = 0; index < chunks.length; index += 1) {
                const survivor = eligible[index];
                const chunk = chunks[index];
                const unchanged = survivor.rawIds.length === chunk.length
                    && survivor.rawIds.every((id, idIndex) => id === chunk[idIndex]);
                if (unchanged) continue;
                const nextPayload = { ...survivor.payload, ids: chunk };
                const result = updateSurvivor.run(JSON.stringify(nextPayload), survivor.id);
                if (result.changes === 1) {
                    updated.push({ id: survivor.id, progress: survivor.progress, payload: nextPayload });
                }
            }

            let collapsed = 0;
            for (let index = chunks.length; index < eligible.length; index += 1) {
                const result = deleteAbsorbed.run(eligible[index].id);
                if (result.changes === 1) collapsed += 1;
            }

            return { collapsed, survivors: chunks.length, updated };
        });

        const result = coalesce();
        for (const survivor of result.updated) {
            appEvents.emit(AppEvent.COMMAND_UPDATED, {
                id: survivor.id,
                type: CommandNames.RetagFiles,
                status: "queued",
                progress: survivor.progress,
                payload: survivor.payload,
            } as CommandEventPayload);
        }
        if (result.collapsed > 0) {
            appEvents.emit(AppEvent.QUEUE_CLEARED);
        }
        return { collapsed: result.collapsed, survivors: result.survivors };
    }

    /**
     * Enqueue an EnrichImportedFiles command, coalescing into an existing
     * queued row for the same provider when the merged batch stays within
     * ENRICH_COALESCE_MAX_FILES for both fileIds and deduplicated
     * albumVideoCovers. Never mutates started, different-provider, or malformed rows.
     */
    static enqueueOrCoalesceEnrichImportedFiles(
        payload: EnrichImportedFilesCommand,
        dedupKey?: string,
    ): number {
        const rawPayload = payload as unknown as Record<string, unknown>;
        const rawHasVideoCover = payload.albumVideoCover != null
            || (Array.isArray(payload.albumVideoCovers) && payload.albumVideoCovers.length > 0);
        if (!Array.isArray(payload.fileIds) || (payload.fileIds.length === 0 && !rawHasVideoCover)) {
            if (!rawHasVideoCover && (!Array.isArray(payload.fileIds) || payload.fileIds.length === 0)) {
                return -1;
            }
        }
        if (!isCoalesceableEnrichImportedFilesPayload(rawPayload)) {
            return this.push(CommandNames.EnrichImportedFiles, payload, dedupKey);
        }

        const fileIds = normalizePositiveIntegerIds(payload.fileIds);
        const albumProviderIds = normalizeStringIds(payload.albumProviderIds);
        const trackProviderIds = normalizeStringIds(payload.trackProviderIds);
        const provider = payload.provider.trim();
        const title = typeof payload.title === "string" ? payload.title : "";
        const albumVideoCovers = collectAlbumVideoCovers(rawPayload);

        if (fileIds.length === 0 && albumVideoCovers.length === 0) return -1;

        const normalizedPayload: EnrichImportedFilesCommand = {
            ...payload,
            title,
            fileIds,
            provider,
            albumProviderIds,
            trackProviderIds,
        };
        delete normalizedPayload.albumVideoCover;
        if (albumVideoCovers.length > 0) {
            normalizedPayload.albumVideoCovers = albumVideoCovers;
        } else {
            delete normalizedPayload.albumVideoCovers;
        }

        const mergeIntoQueued = db.transaction((): { id: number; progress: number; payload: EnrichImportedFilesCommand | null } | { activeId: number } | null => {
            if (dedupKey) {
                const activeSameRef = db.prepare(`
                    SELECT id FROM commands
                    WHERE name = ? AND ref_id = ? AND status = 'started'
                `).get(CommandNames.EnrichImportedFiles, dedupKey) as { id: number } | undefined;
                if (activeSameRef) return { activeId: activeSameRef.id };
            }

            const queuedRows = db.prepare(`
                SELECT id, payload, progress
                FROM commands
                WHERE name = ? AND status = 'queued'
                ORDER BY created_at DESC, id DESC
            `).all(CommandNames.EnrichImportedFiles) as Array<{ id: number; payload: unknown; progress: number | null }>;

            for (const row of queuedRows) {
                const existingPayload = safeParsePayload(row.payload, row.id) as Record<string, unknown>;
                if (!isCoalesceableEnrichImportedFilesPayload(existingPayload)) continue;
                if ((existingPayload.provider as string).trim() !== provider) continue;

                const existingFileIds = normalizePositiveIntegerIds(existingPayload.fileIds as unknown[]);
                const mergedFileSet = new Set(existingFileIds);
                for (const id of fileIds) mergedFileSet.add(id);
                if (mergedFileSet.size > ENRICH_COALESCE_MAX_FILES) continue;

                const existingVideoCovers = collectAlbumVideoCovers(existingPayload);
                const mergedVideoCovers = mergeAlbumVideoCovers(existingVideoCovers, albumVideoCovers);
                if (mergedVideoCovers.length > ENRICH_COALESCE_MAX_FILES) continue;

                const existingAlbumIds = normalizeStringIds(existingPayload.albumProviderIds as unknown[] | undefined);
                const mergedAlbumSet = new Set(existingAlbumIds);
                for (const id of albumProviderIds) mergedAlbumSet.add(id);

                const existingTrackIds = normalizeStringIds(existingPayload.trackProviderIds as unknown[] | undefined);
                const mergedTrackSet = new Set(existingTrackIds);
                for (const id of trackProviderIds) mergedTrackSet.add(id);

                const mergedFileIds = Array.from(mergedFileSet);
                const mergedAlbumIds = Array.from(mergedAlbumSet);
                const mergedTrackIds = Array.from(mergedTrackSet);

                if (
                    numberArraysEqual(existingPayload.fileIds as unknown[], mergedFileIds)
                    && stringArraysEqual(existingPayload.albumProviderIds as unknown[] | undefined, mergedAlbumIds)
                    && stringArraysEqual(existingPayload.trackProviderIds as unknown[] | undefined, mergedTrackIds)
                    && videoCoverKeysEqual(existingVideoCovers, mergedVideoCovers)
                ) {
                    return { id: row.id, progress: Number(row.progress) || 0, payload: null };
                }

                const existingTitle = typeof existingPayload.title === "string" ? existingPayload.title : "";
                const nextPayload: EnrichImportedFilesCommand = {
                    ...(existingPayload as unknown as EnrichImportedFilesCommand),
                    title: existingTitle.trim() ? existingTitle : title,
                    provider,
                    fileIds: mergedFileIds,
                    albumProviderIds: mergedAlbumIds,
                    trackProviderIds: mergedTrackIds,
                };
                delete nextPayload.albumVideoCover;
                if (mergedVideoCovers.length > 0) {
                    nextPayload.albumVideoCovers = mergedVideoCovers;
                } else {
                    delete nextPayload.albumVideoCovers;
                }

                const updated = db.prepare(`
                    UPDATE commands
                    SET payload = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'queued'
                `).run(JSON.stringify(nextPayload), row.id);
                if (updated.changes === 1) {
                    return { id: row.id, progress: Number(row.progress) || 0, payload: nextPayload };
                }
            }

            return null;
        });

        const outcome = mergeIntoQueued();
        if (outcome && "activeId" in outcome) return outcome.activeId;
        if (outcome) {
            if (outcome.payload) {
                appEvents.emit(AppEvent.COMMAND_UPDATED, {
                    id: outcome.id,
                    type: CommandNames.EnrichImportedFiles,
                    status: "queued",
                    progress: outcome.progress,
                    payload: outcome.payload,
                } as CommandEventPayload);
            }
            return outcome.id;
        }

        return this.push(CommandNames.EnrichImportedFiles, normalizedPayload, dedupKey);
    }

    /**
     * Collapse fragmented queued EnrichImportedFiles rows per provider into
     * bounded <= ENRICH_COALESCE_MAX_FILES survivor rows in one transaction,
     * deduplicating albumVideoCovers by (provider, providerAlbumId, albumDir).
     * Preserves started, different-provider, and malformed rows.
     */
    static coalesceQueuedEnrichImportedFiles(): { collapsed: number; survivors: number } {
        const coalesce = db.transaction(() => {
            const queuedRows = db.prepare(`
                SELECT id, payload, progress
                FROM commands
                WHERE name = ? AND status = 'queued'
                ORDER BY id ASC
            `).all(CommandNames.EnrichImportedFiles) as Array<{ id: number; payload: unknown; progress: number | null }>;

            type EligibleEnrichRow = {
                id: number;
                progress: number;
                provider: string;
                payload: Record<string, unknown>;
                rawFileIds: number[];
                rawAlbumProviderIds: unknown[] | undefined;
                rawTrackProviderIds: unknown[] | undefined;
                fileIds: number[];
                albumProviderIds: string[];
                trackProviderIds: string[];
                albumVideoCovers: AlbumVideoCoverRequest[];
            };

            const byProvider = new Map<string, EligibleEnrichRow[]>();
            for (const row of queuedRows) {
                const existingPayload = safeParsePayload(row.payload, row.id) as Record<string, unknown>;
                if (!isCoalesceableEnrichImportedFilesPayload(existingPayload)) continue;
                const provider = (existingPayload.provider as string).trim();
                const rawFileIds = existingPayload.fileIds as number[];
                const fileIds = normalizePositiveIntegerIds(rawFileIds);
                const albumVideoCovers = collectAlbumVideoCovers(existingPayload);
                if (fileIds.length === 0 && albumVideoCovers.length === 0) continue;
                const list = byProvider.get(provider) ?? [];
                list.push({
                    id: row.id,
                    progress: Number(row.progress) || 0,
                    provider,
                    payload: existingPayload,
                    rawFileIds,
                    rawAlbumProviderIds: existingPayload.albumProviderIds as unknown[] | undefined,
                    rawTrackProviderIds: existingPayload.trackProviderIds as unknown[] | undefined,
                    fileIds,
                    albumProviderIds: normalizeStringIds(existingPayload.albumProviderIds as unknown[] | undefined),
                    trackProviderIds: normalizeStringIds(existingPayload.trackProviderIds as unknown[] | undefined),
                    albumVideoCovers,
                });
                byProvider.set(provider, list);
            }

            const updateSurvivor = db.prepare(`
                UPDATE commands
                SET payload = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'queued'
            `);
            const deleteAbsorbed = db.prepare(`
                DELETE FROM commands
                WHERE id = ? AND status = 'queued'
            `);

            const updated: Array<{ id: number; progress: number; payload: EnrichImportedFilesCommand }> = [];
            let collapsed = 0;
            let survivors = 0;

            for (const [provider, rows] of byProvider.entries()) {
                if (rows.length <= 1) {
                    survivors += rows.length;
                    continue;
                }

                // First-fit packing keeps each row's album/track provider IDs
                // and album video cover requests in the same survivor batch as
                // its fileIds and guarantees strict idempotency on subsequent runs.
                type EnrichBucket = {
                    survivor: EligibleEnrichRow;
                    fileIds: number[];
                    albumProviderIds: string[];
                    albumProviderIdSet: Set<string>;
                    trackProviderIds: string[];
                    trackProviderIdSet: Set<string>;
                    albumVideoCovers: AlbumVideoCoverRequest[];
                    absorbedIds: number[];
                };

                const seenFileIds = new Set<number>();
                const seenVideoCoverKeys = new Set<string>();
                const buckets: EnrichBucket[] = [];

                for (const row of rows) {
                    const freshFileIds = row.fileIds.filter((id) => !seenFileIds.has(id));
                    const freshVideoCovers = row.albumVideoCovers.filter(
                        (entry) => !seenVideoCoverKeys.has(albumVideoCoverKey(entry)),
                    );
                    let target: EnrichBucket | undefined;
                    if (freshFileIds.length === 0 && freshVideoCovers.length === 0 && buckets.length > 0) {
                        target = buckets[0];
                    } else {
                        target = buckets.find((bucket) => (
                            bucket.fileIds.length + freshFileIds.length <= ENRICH_COALESCE_MAX_FILES
                            && bucket.albumVideoCovers.length + freshVideoCovers.length <= ENRICH_COALESCE_MAX_FILES
                        ));
                    }

                    if (target) {
                        for (const id of freshFileIds) {
                            target.fileIds.push(id);
                            seenFileIds.add(id);
                        }
                        for (const id of row.albumProviderIds) {
                            if (!target.albumProviderIdSet.has(id)) {
                                target.albumProviderIdSet.add(id);
                                target.albumProviderIds.push(id);
                            }
                        }
                        for (const id of row.trackProviderIds) {
                            if (!target.trackProviderIdSet.has(id)) {
                                target.trackProviderIdSet.add(id);
                                target.trackProviderIds.push(id);
                            }
                        }
                        for (const entry of freshVideoCovers) {
                            target.albumVideoCovers.push(entry);
                            seenVideoCoverKeys.add(albumVideoCoverKey(entry));
                        }
                        target.absorbedIds.push(row.id);
                    } else {
                        for (const id of freshFileIds) seenFileIds.add(id);
                        for (const entry of freshVideoCovers) seenVideoCoverKeys.add(albumVideoCoverKey(entry));
                        buckets.push({
                            survivor: row,
                            fileIds: [...freshFileIds],
                            albumProviderIds: [...row.albumProviderIds],
                            albumProviderIdSet: new Set(row.albumProviderIds),
                            trackProviderIds: [...row.trackProviderIds],
                            trackProviderIdSet: new Set(row.trackProviderIds),
                            albumVideoCovers: [...freshVideoCovers],
                            absorbedIds: [],
                        });
                    }
                }

                for (const bucket of buckets) {
                    const { survivor } = bucket;
                    const unchanged = numberArraysEqual(survivor.rawFileIds, bucket.fileIds)
                        && stringArraysEqual(survivor.rawAlbumProviderIds, bucket.albumProviderIds)
                        && stringArraysEqual(survivor.rawTrackProviderIds, bucket.trackProviderIds)
                        && videoCoverKeysEqual(survivor.albumVideoCovers, bucket.albumVideoCovers)
                        && survivor.payload.provider === provider;
                    if (!unchanged) {
                        const nextPayload: EnrichImportedFilesCommand = {
                            ...(survivor.payload as unknown as EnrichImportedFilesCommand),
                            title: typeof survivor.payload.title === "string" ? survivor.payload.title : "",
                            provider,
                            fileIds: bucket.fileIds,
                            albumProviderIds: bucket.albumProviderIds,
                            trackProviderIds: bucket.trackProviderIds,
                        };
                        delete nextPayload.albumVideoCover;
                        if (bucket.albumVideoCovers.length > 0) {
                            nextPayload.albumVideoCovers = bucket.albumVideoCovers;
                        } else {
                            delete nextPayload.albumVideoCovers;
                        }
                        const result = updateSurvivor.run(JSON.stringify(nextPayload), survivor.id);
                        if (result.changes === 1) {
                            updated.push({ id: survivor.id, progress: survivor.progress, payload: nextPayload });
                        }
                    }
                    for (const absorbedId of bucket.absorbedIds) {
                        const result = deleteAbsorbed.run(absorbedId);
                        if (result.changes === 1) collapsed += 1;
                    }
                    survivors += 1;
                }
            }

            return { collapsed, survivors, updated };
        });

        const result = coalesce();
        for (const survivor of result.updated) {
            appEvents.emit(AppEvent.COMMAND_UPDATED, {
                id: survivor.id,
                type: CommandNames.EnrichImportedFiles,
                status: "queued",
                progress: survivor.progress,
                payload: survivor.payload,
            } as CommandEventPayload);
        }
        if (result.collapsed > 0) {
            appEvents.emit(AppEvent.QUEUE_CLEARED);
        }
        return { collapsed: result.collapsed, survivors: result.survivors };
    }

    static all(
        typePattern: string = '%',
        statusPattern: string = '%',
        limit: number = 50,
        offset: number = 0,
        options: { orderBy?: 'created_desc' | 'execution' | 'history' | 'live_activity' | 'download_activity' | 'queue_order' } = {},
    ): CommandModel[] {
        const orderBy = options.orderBy === 'execution'
            ? buildExecutionOrderClause()
            : options.orderBy === 'history'
                ? buildHistoryOrderClause()
                : options.orderBy === 'download_activity'
                    ? buildLiveActivityOrderClause(undefined, "durable")
                    : options.orderBy === 'live_activity'
                    ? buildLiveActivityOrderClause()
                    : options.orderBy === 'queue_order'
                        ? buildDurableQueueOrderClause()
                        : 'created_at DESC, id DESC';
        const jobs = db.prepare(`
SELECT * FROM commands 
            WHERE name LIKE ? AND status LIKE ?
            ORDER BY ${orderBy}
LIMIT ? OFFSET ?
    `).all(typePattern, statusPattern, limit, offset) as any[];

        return jobs
            .map((job) => applyOverlay(hydrateJobRow(job as { name: string; payload: unknown; id: number } & Record<string, unknown>)))
            .filter((job): job is CommandModel => job !== null);
    }

    /**
     * Live queue only. Sorts ids first so finished-history payloads never hide
     * queued/started rows the way `all("%", "%", 200)` did.
     */
    static listLive(
        limit: number = 200,
        offset: number = 0,
        filters?: { types?: readonly CommandName[]; statuses?: readonly ("queued" | "started")[] },
    ): CommandModel[] {
        const statuses = filters?.statuses ?? ["queued", "started"];
        if (limit <= 0 || statuses.length === 0 || (filters?.types && filters.types.length === 0)) {
            return [];
        }
        const safeOffset = Math.max(0, Math.floor(offset));
        const statusPlaceholders = statuses.map(() => "?").join(",");
        const typeClause = filters?.types?.length ? `AND name IN (${buildTypeInClause(filters.types)})` : "";
        const params: unknown[] = [...statuses, ...(filters?.types ?? []), limit, safeOffset];
        const orderBy = buildExecutionOrderClause();
        const jobs = db.prepare(`
            SELECT * FROM commands
            WHERE id IN (
                SELECT id FROM commands
                WHERE status IN (${statusPlaceholders})
                  ${typeClause}
                ORDER BY ${orderBy}
                LIMIT ? OFFSET ?
            )
            ORDER BY ${orderBy}
        `).all(...params) as any[];

        return jobs
            .map((job) => hydrateJobRow(job as { name: string; payload: unknown; id: number } & Record<string, unknown>))
            .filter((job): job is CommandModel => job !== null);
    }

    static countLive(
        filters?: { types?: readonly CommandName[]; statuses?: readonly ("queued" | "started")[] },
    ): number {
        const statuses = filters?.statuses ?? ["queued", "started"];
        if (statuses.length === 0 || (filters?.types && filters.types.length === 0)) {
            return 0;
        }
        const statusPlaceholders = statuses.map(() => "?").join(",");
        const typeClause = filters?.types?.length ? `AND name IN (${buildTypeInClause(filters.types)})` : "";
        const params: unknown[] = [...statuses, ...(filters?.types ?? [])];
        const row = db.prepare(`
            SELECT COUNT(*) AS count FROM commands
            WHERE status IN (${statusPlaceholders})
              ${typeClause}
        `).get(...params) as { count?: number } | undefined;
        return Number(row?.count ?? 0);
    }

    static listJobsByTypesAndStatuses(
        types: readonly CommandName[],
        statuses: readonly CommandStatus[],
        limit: number = 200,
        offset: number = 0,
        options: { orderBy?: 'created_desc' | 'started_first_created_desc' | 'execution' | 'history' | 'live_activity' | 'download_activity' | 'queue_order' } = {},
    ): CommandModel[] {
        if (types.length === 0 || statuses.length === 0) {
            return [];
        }

        const typePlaceholders = buildTypeInClause(types);
        const statusPlaceholders = statuses.map(() => '?').join(',');
        const orderBy = options.orderBy === 'execution'
            ? (usesDurableDownloadOrder(types) ? buildDurableQueueOrderClause() : buildExecutionOrderClause())
            : options.orderBy === 'history'
                ? buildHistoryOrderClause()
                : options.orderBy === 'download_activity'
                    ? buildLiveActivityOrderClause(undefined, "durable")
                    : options.orderBy === 'live_activity'
                        ? buildLiveActivityOrderClause()
                        : options.orderBy === 'queue_order'
                            ? buildDurableQueueOrderClause()
                            : options.orderBy === 'started_first_created_desc'
                                ? "CASE WHEN status = 'started' THEN 0 ELSE 1 END ASC, created_at DESC, id DESC"
                                : 'created_at DESC, id DESC';
        // Sort ids from the index that holds every sort column, then fetch the
        // page. Any other index reads each row, multi-KB payload included.
        const jobs = db.prepare(`
            SELECT * FROM commands
            WHERE id IN (
                SELECT id FROM commands INDEXED BY idx_commands_queue_view
                WHERE name IN (${typePlaceholders})
                  AND status IN (${statusPlaceholders})
                ORDER BY ${orderBy}
                LIMIT ? OFFSET ?
            )
            ORDER BY ${orderBy}
        `).all(...types, ...statuses, limit, offset) as any[];

        return jobs
            .map((job) => hydrateJobRow(job as { name: string; payload: unknown; id: number } & Record<string, unknown>))
            .filter((job): job is CommandModel => job !== null);
    }

    static countJobsByTypesAndStatuses(
        types: readonly CommandName[],
        statuses: readonly CommandStatus[],
    ): number {
        if (types.length === 0 || statuses.length === 0) {
            return 0;
        }

        const typePlaceholders = buildTypeInClause(types);
        const statusPlaceholders = statuses.map(() => '?').join(',');
        const row = db.prepare(`
            SELECT COUNT(*) as count
            FROM commands
            WHERE name IN (${typePlaceholders})
              AND status IN (${statusPlaceholders})
        `).get(...types, ...statuses) as { count?: number } | undefined;

        return Number(row?.count || 0);
    }

    /**
     * Get paginated job history
     */
    static getHistory(limit: number = 50, offset: number = 0): CommandModel[] {
        const jobs = db.prepare(`
            SELECT * FROM commands INDEXED BY idx_commands_finished
            WHERE status IN ('completed', 'failed', 'cancelled')
            ORDER BY datetime(COALESCE(completed_at, started_at, created_at)) DESC, id DESC
            LIMIT ? OFFSET ?
        `).all(limit, offset) as any[];

        return jobs
            .map((job) => hydrateJobRow(job as { name: string; payload: unknown; id: number } & Record<string, unknown>))
            .filter((job): job is CommandModel => job !== null);
    }

    static getNextJobByTypes(types: readonly CommandName[]): CommandModel | null {
        if (types.length === 0) {
            return null;
        }

        const placeholders = buildTypeInClause(types);
        const orderBy = usesDurableDownloadOrder(types)
            ? buildDurableQueueOrderClause()
            : buildExecutionOrderClause();
        const job = db.prepare(`
            SELECT * FROM commands
            WHERE status = 'queued'
              AND name IN (${placeholders})
              AND (retry_after IS NULL OR julianday(retry_after) <= julianday('now'))
            ORDER BY
${orderBy}
            LIMIT 1
        `).get(...types) as any;

        if (!job) return null;

        return hydrateJobRow(job as { name: string; payload: unknown; id: number } & Record<string, unknown>);
    }

    /**
     * Return the top-N pending jobs across all given types, sorted globally by priority.
     * Used by the Scheduler for CommandQueue selection:
     * the caller iterates the list and picks the first job that passes exclusivity checks.
     *
     * `perTypeLimit` caps how many candidates any single command type contributes
     * to the window. Without it, a deep backlog of one type (e.g. hundreds of
     * queued RefreshArtist during intake) fills the whole window; if that type is
     * concurrency-capped, every other queued type is starved out of consideration
     * and worker slots idle. The per-type rank keeps a deep backlog of one
     * type from starving every other queued type out of the bounded SQL window.
     */
    static getTopPendingJobsByTypes(types: readonly CommandName[], limit: number = 20, perTypeLimit?: number): CommandModel[] {
        if (types.length === 0) return [];

        const placeholders = buildTypeInClause(types);
        const orderBy = usesDurableDownloadOrder(types)
            ? buildDurableQueueOrderClause()
            : buildExecutionOrderClause();
        const rows = (perTypeLimit && perTypeLimit > 0
            ? db.prepare(`
                SELECT * FROM (
                    SELECT *, ROW_NUMBER() OVER (
                        PARTITION BY name
                        ORDER BY
${orderBy}
                    ) AS __type_rank
                    FROM commands
                    WHERE status = 'queued'
                      AND name IN (${placeholders})
                      AND (retry_after IS NULL OR julianday(retry_after) <= julianday('now'))
                )
                WHERE __type_rank <= ?
                ORDER BY
${orderBy}
                LIMIT ?
            `).all(...types, perTypeLimit, limit)
            : db.prepare(`
                SELECT * FROM commands
                WHERE status = 'queued'
                  AND name IN (${placeholders})
                  AND (retry_after IS NULL OR julianday(retry_after) <= julianday('now'))
                ORDER BY
${orderBy}
                LIMIT ?
            `).all(...types, limit)) as any[];

        return rows
            .map((row) => {
                delete row.__type_rank;
                return hydrateJobRow(row as { name: string; payload: unknown; id: number } & Record<string, unknown>);
            })
            .filter((job): job is CommandModel => job !== null);
    }

    /**
     * Atomically claim a queued non-download command for one execution attempt.
     *
     * `workerId` is a fresh, opaque token for this exact attempt. Every
     * lifecycle write from the worker must carry it, preventing a worker whose
     * lease was recovered from completing or advancing the replacement attempt.
     */
    static claimForExecution(
        id: number,
        workerId: string,
        leaseMs: number,
        now: Date = new Date(),
    ): CommandModel | null {
        const startedAt = leaseTimestamp(now);
        const expiresAt = leaseExpiry(now, leaseMs);
        const claim = db.transaction(() => {
            const result = db.prepare(`
                UPDATE commands
                SET
                    status = 'started',
                    started_at = CASE WHEN progress_phase IN ('checkpoint ready', '${FILE_CHECKPOINT_RESUME_PHASE}')
                        THEN COALESCE(started_at, ?) ELSE ? END,
                    completed_at = NULL,
                    updated_at = ?,
                    worker_id = ?,
                    attempt = attempt + 1,
                    heartbeat_at = ?,
                    last_progress_at = ?,
                    progress_phase = 'starting',
                    progress_current = CASE WHEN progress_phase = '${FILE_CHECKPOINT_RESUME_PHASE}' THEN progress_current ELSE progress END,
                    progress_total = CASE WHEN progress_phase = '${FILE_CHECKPOINT_RESUME_PHASE}' THEN COALESCE(progress_total, 100) ELSE 100 END,
                    lease_expires_at = ?,
                    blocked_reason = NULL,
                    retry_after = NULL,
                    error = NULL
                WHERE id = ?
                  AND status = 'queued'
                  AND (retry_after IS NULL OR julianday(retry_after) <= julianday(?))
            `).run(
                startedAt,
                startedAt,
                startedAt,
                workerId,
                startedAt,
                startedAt,
                expiresAt,
                id,
                startedAt,
            );
            if (result.changes === 0) return null;
            return this.get(id);
        });

        const claimStartedAt = Date.now();
        const job = claim();
        const claimMs = Date.now() - claimStartedAt;
        if (claimMs >= SLOW_SQLITE_WRITE_WAIT_MS) {
            console.warn(`[CommandQueue] Claiming command #${id} took ${claimMs}ms; ${describeSqliteWriter()}`);
        }
        if (!job) return null;
        clearCommandUpdateThrottle(id);
        appEvents.emit(AppEvent.COMMAND_UPDATED, {
            id,
            type: job.name,
            status: "started",
            progress: job.progress,
            payload: job.payload,
        } as CommandEventPayload);
        return job;
    }

    static markProcessing(id: number): boolean {
        const result = db.prepare(`
            UPDATE commands
            SET status = 'started', started_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'queued'
        `).run(id);
        if (result.changes === 0) return false;
        clearCommandUpdateThrottle(id);
        const job = this.get(id);
        if (job) appEvents.emit(AppEvent.COMMAND_UPDATED, { id, type: job.name, status: 'started', progress: job.progress } as CommandEventPayload);
        return true;
    }

    static isExecutionOwner(id: number, workerId: string): boolean {
        const row = db.prepare(`
            SELECT 1 AS owned
            FROM commands
            WHERE id = ? AND status = 'started' AND worker_id = ?
        `).get(id, workerId) as { owned: number } | undefined;
        return row?.owned === 1;
    }

    static renewLease(
        id: number,
        workerId: string,
        leaseMs: number,
        now: Date = new Date(),
    ): boolean {
        const heartbeatAt = leaseTimestamp(now);
        const result = db.prepare(`
            UPDATE commands
            SET heartbeat_at = ?, lease_expires_at = ?
            WHERE id = ? AND status = 'started' AND worker_id = ?
        `).run(heartbeatAt, leaseExpiry(now, leaseMs), id, workerId);
        return result.changes === 1;
    }

    static updateProgress(id: number, progress: number, workerId?: string) {
        this.updateProgressMessage(id, { progress, workerId });
    }

    /** Release resources only after a handler has finished its current work
     * unit. Ownership fencing prevents a retired worker from requeueing work. */
    static continueOwnedCommand(id: number, workerId: string, payloadPatch: Partial<CommandBodyCommon>,
        options: { blockedReason?: string; progressPhase?: string; retryDelayMs?: number } = {}): boolean {
        const continued = db.transaction(() => {
            if (!this.isExecutionOwner(id, workerId)) return false;
            this.updateState(id, { payloadPatch, workerId });
            // A completed work unit releases its turn as well as its worker.
            // Keeping the original rank lets a root scan reclaim every slice
            // ahead of operator work. Priority and manual-trigger rank remain
            // authoritative; this only rotates FIFO within those groups. A
            // download keeps its place in the user's durable download order.
            const tail = db.prepare(`
                SELECT MAX(queue_order) AS rank FROM commands
                WHERE status IN ('queued', 'started')
                  AND name IN (${buildTypeInClause(NON_DOWNLOAD_COMMAND_NAMES)})
            `).get(...NON_DOWNLOAD_COMMAND_NAMES) as { rank: number | null };
            const result = db.prepare(`
                UPDATE commands SET status = 'queued', worker_id = NULL,
                    heartbeat_at = NULL, lease_expires_at = NULL,
                    attempt = MAX(attempt - 1, 0), blocked_reason = ?,
                    progress_phase = ?, retry_after = ?,
                    queue_order = CASE WHEN name IN (${buildTypeInClause(DOWNLOAD_COMMAND_NAMES)}) THEN queue_order ELSE ? END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'started' AND worker_id = ?
            `).run(options.blockedReason ?? null,
                options.progressPhase ?? "checkpoint ready",
                options.retryDelayMs ? leaseExpiry(new Date(), options.retryDelayMs) : null,
                ...DOWNLOAD_COMMAND_NAMES, (tail.rank ?? 0) + QUEUE_RANK_STEP, id, workerId);
            return result.changes === 1;
        })();
        if (!continued) return false;
        clearCommandOverlay(id);
        clearCommandUpdateThrottle(id);
        const job = this.get(id);
        if (job) appEvents.emit(AppEvent.COMMAND_UPDATED, {
            id, type: job.name, status: 'queued', progress: job.progress, payload: job.payload,
        } as CommandEventPayload);
        return true;
    }

    /** Put a running command back in the queue until background work is resumed. */
    static pauseOwnedCommand(id: number, workerId: string): boolean {
        return this.continueOwnedCommand(id, workerId, {}, { progressPhase: "paused" });
    }

    /** True when a running command must stop at its next safe point: it was cancelled, or background work is paused. */
    static stopRequested(id: number): boolean {
        return Boolean(this.get(id)?.payload.cancelRequested) || isBackgroundWorkPaused();
    }

    /** Why no completed download can be imported now. `running` tells that a command explains it. */
    static importBlocker(job?: CommandModel): { reason: string; running: boolean } | null {
        const { canStart, reason } = CommandManager.canStartCommand(CommandNames.ImportDownload, job?.payload, job?.ref_id ?? null, {
            excludeCommandId: job?.id, excludeRunningTypes: DOWNLOAD_COMMAND_NAMES,
        });
        if (!canStart) {
            if (!FileMutationJournal.hasPending({ ignoreLiveOwners: true })) return { reason: reason ?? "Another command is running", running: true };
            const writer = CommandManager.runningLibraryFileWriter();
            return writer
                ? { reason: `"${writer}" is changing library files`, running: true }
                : { reason: reason ?? "Interrupted file changes must be recovered first", running: false };
        }
        // A steady stream of completed downloads must not take every disk
        // slot ahead of a file operation explicitly requested in the UI.
        // Only yield to eligible work, so delayed retries or commands still
        // blocked by exclusivity cannot strand an import handoff.
        // Folder-scoped retag and rename lock one album. They must not
        // make an import wait behind a queued library retag. Only a global
        // disk command (move artist, cleanup) still gets this yield, and not
        // while background work is paused: it would not start.
        if (isBackgroundWorkPaused()) return null;
        const diskTypes = NON_DOWNLOAD_COMMAND_NAMES.filter(name => commandDiskScope(CommandManager.getDefinition(name)) === "global");
        const waiting = db.prepare(`
            SELECT * FROM commands WHERE status = 'queued'
              AND name IN (${diskTypes.map(() => '?').join(',')})
              AND trigger = ? AND priority >= ?
              AND (retry_after IS NULL OR julianday(retry_after) <= julianday('now'))
            ORDER BY ${buildExecutionOrderClause()}
            LIMIT 20
        `).all(...diskTypes, CommandTrigger.Manual, CommandPriority.Interactive);
        for (const row of waiting) {
            const candidate = hydrateJobRow(row as Parameters<typeof hydrateJobRow>[0]);
            if (candidate && CommandManager.canStartCommand(candidate.name, candidate.payload, candidate.ref_id, {
                excludeRunningTypes: DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
            }).canStart) {
                return { reason: `"${CommandManager.getDefinition(candidate.name).name}" goes first`, running: true };
            }
        }
        return null;
    }

    /** The download keeps its queue identity while its import takes the shared
     * disk slot. Check and reserve atomically against scheduler claims. */
    static claimImportForExecution(id: number, workerId: string, now: Date = new Date()): boolean {
        const nowTimestamp = now.toISOString();
        return db.transaction(() => {
            const job = this.get(id);
            if (!job || job.status !== "started" || job.worker_id !== workerId || job.progress_phase === "importing") return false;
            if (this.importBlocker(job)) return false;
            return db.prepare(`UPDATE commands
                SET progress_phase = 'importing',
                    blocked_reason = NULL,
                    last_progress_at = ?,
                    heartbeat_at = ?,
                    updated_at = ?
                WHERE id = ? AND status = 'started' AND worker_id = ?`).run(
                nowTimestamp,
                nowTimestamp,
                nowTimestamp,
                id,
                workerId,
            ).changes === 1;
        })();
    }

    /** Transient UI telemetry, coalesced in memory with periodic checkpoints.
     * Execution plans and import handoffs must use durable updateState instead. */
    static updateProgressMessage(id: number, options: {
        progress?: number;
        description?: string;
        workerId?: string;
    }): void {
        const { progress, description, workerId } = options;
        const current = this.get(id);
        if (!current || TERMINAL_COMMAND_STATUSES.has(current.status)) return;
        if (workerId && (current.status !== "started" || current.worker_id !== workerId)) return;

        let overlay = commandOverlays.get(id);
        const now = Date.now();
        if (!overlay || overlay.workerId !== workerId) {
            clearCommandOverlay(id);
            overlay = { lastWrittenAt: Date.now(), workerId };
            commandOverlays.set(id, overlay);
        }
        if (progress !== undefined) {
            overlay.progress = progress;
            overlay.progressCurrent = progress;
            overlay.progressTotal = 100;
        }
        if (description !== undefined) {
            overlay.progressPhase = description;
            overlay.payloadPatch = { ...overlay.payloadPatch, description };
        }
        overlay.lastProgressAt = new Date(now).toISOString();

        const updated = applyOverlay(current)!;
        emitThrottledCommandUpdate({ id, type: current.name, status: current.status, progress: updated.progress, payload: updated.payload } as CommandEventPayload);
        scheduleCommandOverlay(id, overlay);
    }

    static prepareStateUpdate<K extends CommandName = CommandName>(id: number, options: {
        progress?: number | null;
        payloadPatch?: Partial<CommandBodyMap[K]>;
        workerId?: string;
        progressPhase?: string | null;
        progressCurrent?: number | null;
        progressTotal?: number | null;
        blockedReason?: string | null;
        /** A long synchronous step cannot run the lease timer. A sub-phase tick renews it. */
        renewHeartbeat?: boolean;
    }, currentOverride?: CommandModel | null): {
        id: number;
        workerId?: string;
        sql: string;
        params: unknown[];
        current: CommandModel;
    } | null {
        const current = currentOverride !== undefined ? currentOverride : this.get(id);
        if (!current) return null;
        if (TERMINAL_COMMAND_STATUSES.has(current.status)) return null;
        if (options.workerId && (current.status !== "started" || current.worker_id !== options.workerId)) {
            return null;
        }

        const updates: string[] = ["updated_at = CURRENT_TIMESTAMP"];
        const params: unknown[] = [];
        let advancesProgress = false;

        if (options.progress !== undefined) {
            updates.push("progress = ?");
            params.push(options.progress);
            updates.push("progress_current = ?");
            params.push(options.progress);
            updates.push("progress_total = COALESCE(progress_total, 100)");
            advancesProgress = true;
        }

        if (options.payloadPatch) {
            const patched = buildPayloadPatchSql(options.payloadPatch as Record<string, unknown>);
            if (patched) {
                updates.push(patched.sql);
                params.push(...patched.params);
            }
        }

        if (options.progressPhase !== undefined) {
            updates.push("progress_phase = ?");
            params.push(options.progressPhase);
            advancesProgress = true;
        }
        if (options.progressCurrent !== undefined) {
            updates.push("progress_current = ?");
            params.push(options.progressCurrent);
            advancesProgress = true;
        }
        if (options.progressTotal !== undefined) {
            updates.push("progress_total = ?");
            params.push(options.progressTotal);
            advancesProgress = true;
        }
        if (options.blockedReason !== undefined) {
            updates.push("blocked_reason = ?");
            params.push(options.blockedReason);
        }
        if (options.renewHeartbeat) {
            updates.push("heartbeat_at = CURRENT_TIMESTAMP");
        }
        if (advancesProgress) {
            updates.push("last_progress_at = CURRENT_TIMESTAMP");
            if (current.lease_expires_at != null) {
                const currentLeaseMs = Math.max(
                    60_000,
                    parseSqliteDate(current.lease_expires_at) - parseSqliteDate(current.heartbeat_at || current.started_at),
                );
                updates.push("lease_expires_at = ?");
                params.push(leaseExpiry(new Date(), currentLeaseMs));
            }
            if (options.blockedReason === undefined) {
                updates.push("blocked_reason = NULL");
            }
        }

        if (updates.length === 1) {
            return null;
        }

        params.push(id);
        let ownershipClause = " AND status NOT IN ('completed', 'failed', 'cancelled')";
        if (options.workerId) {
            ownershipClause = " AND status = 'started' AND worker_id = ?";
            params.push(options.workerId);
        }

        return {
            id,
            workerId: options.workerId,
            sql: `UPDATE commands SET ${updates.join(", ")} WHERE id = ?${ownershipClause}`,
            params,
            current,
        };
    }

    /** Execute a prepared state update as a single synchronous SQLite statement. */
    static applyPreparedStateUpdate(prepared: { id: number; workerId?: string; sql: string; params: unknown[] }): number {
        flushCommandOverlay(prepared.id, prepared.workerId);
        return db.prepare(prepared.sql).run(...prepared.params).changes;
    }

    /** Post-write overlay cleanup and event emission. Run outside the write gate. */
    static finalizeStateUpdate(id: number, changes: number): CommandModel | null {
        clearCommandOverlay(id);
        if (changes === 0) return null;
        const updated = this.get(id);
        if (updated) {
            emitThrottledCommandUpdate({
                id,
                type: updated.name,
                status: updated.status,
                progress: updated.progress,
                payload: updated.payload,
            } as CommandEventPayload);
        }
        return updated;
    }

    static updateState<K extends CommandName = CommandName>(id: number, options: {
        progress?: number | null;
        payloadPatch?: Partial<CommandBodyMap[K]>;
        workerId?: string;
        progressPhase?: string | null;
        progressCurrent?: number | null;
        progressTotal?: number | null;
        blockedReason?: string | null;
        /** A long synchronous step cannot run the lease timer. A sub-phase tick renews it. */
        renewHeartbeat?: boolean;
    }) {
        const current = this.get(id);
        if (!current) return null;
        if (TERMINAL_COMMAND_STATUSES.has(current.status)) return options.workerId ? null : current;
        if (options.workerId && (current.status !== "started" || current.worker_id !== options.workerId)) {
            return null;
        }

        flushCommandOverlay(id, options.workerId);
        clearCommandOverlay(id);

        const prepared = this.prepareStateUpdate(id, options, current);
        if (!prepared) {
            return current;
        }

        const changes = this.applyPreparedStateUpdate(prepared);
        return this.finalizeStateUpdate(id, changes);
    }

    static complete(id: number, workerId?: string): boolean {
        flushCommandOverlay(id, workerId);
        const ownershipClause = workerId
            ? "status = 'started' AND worker_id = ?"
            : "status NOT IN ('completed', 'failed', 'cancelled')";
        const params: unknown[] = [id];
        if (workerId) params.push(workerId);
        const result = db.transaction(() => {
        const completed = db.prepare(`
            UPDATE commands
            SET
                status = 'completed',
                progress = 100,
                progress_current = COALESCE(progress_total, 100),
                progress_total = COALESCE(progress_total, 100),
                progress_phase = 'completed',
                blocked_reason = NULL,
                lease_expires_at = NULL,
                retry_after = NULL,
                completed_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND ${ownershipClause}
        `).run(...params);
        if (completed.changes > 0) {
            const job = this.get(id);
            if (job) recordRootScanCompletion({ ...job, status: "completed" });
        }
        return completed;
        })();
        if (result.changes === 0) return false;
        clearCommandOverlay(id);
        clearCommandUpdateThrottle(id);
        const job = this.get(id);
        if (job) appEvents.emit(AppEvent.COMMAND_UPDATED, { id, type: job.name, status: 'completed', progress: 100 } as CommandEventPayload);
        return true;
    }

    static fail(id: number, error: string, workerId?: string): boolean {
        flushCommandOverlay(id, workerId);
        const ownershipClause = workerId
            ? "status = 'started' AND worker_id = ?"
            : "status NOT IN ('completed', 'failed', 'cancelled')";
        const params: unknown[] = [error, id];
        if (workerId) params.push(workerId);
        const result = db.prepare(`
            UPDATE commands 
            SET
                status = 'failed',
                error = ?,
                attempts = attempts + 1,
                progress_phase = 'failed',
                blocked_reason = 'failed',
                lease_expires_at = NULL,
                retry_after = NULL,
                completed_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND ${ownershipClause}
        `).run(...params);
        if (result.changes === 0) return false;
        clearCommandOverlay(id);
        clearCommandUpdateThrottle(id);
        const job = this.get(id);
        if (job) appEvents.emit(AppEvent.COMMAND_UPDATED, { id, type: job.name, status: 'failed', progress: job.progress, error } as CommandEventPayload);
        return true;
    }

    static cancel(id: number, workerId?: string): boolean {
        flushCommandOverlay(id, workerId);
        const result = db.prepare(`UPDATE commands SET status = 'cancelled', progress_phase = 'cancelled',
            lease_expires_at = NULL, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? ${workerId ? "AND status = 'started' AND worker_id = ?" : ""}`)
            .run(id, ...(workerId ? [workerId] : []));
        if (result.changes === 0) return false;
        clearCommandOverlay(id);
        clearCommandUpdateThrottle(id);
        const job = this.get(id);
        if (job) appEvents.emit(AppEvent.COMMAND_UPDATED, { id, type: job.name, status: 'cancelled', progress: job.progress } as CommandEventPayload);
        return true;
    }

    static retry(id: number) {
        const retryCommand = db.transaction(() => {
            const command = db.prepare(`
                SELECT name, queue_order
                FROM commands
                WHERE id = ?
            `).get(id) as { name: CommandName; queue_order: number | null } | undefined;
            if (!command) return;

            let queueOrder = command.queue_order;
            if (isDownloadJobType(command.name)) {
                const conflict = db.prepare(`
                    SELECT id
                    FROM commands
                    WHERE id <> ?
                      AND status IN ('queued', 'started')
                      AND name IN (${buildTypeInClause(DOWNLOAD_COMMAND_NAMES)})
                      AND queue_order = ?
                    LIMIT 1
                `).get(id, ...DOWNLOAD_COMMAND_NAMES, queueOrder) as { id: number } | undefined;
                if (conflict || queueOrder == null) {
                    const liveTail = db.prepare(`
                        SELECT MAX(queue_order) AS queue_order
                        FROM commands
                        WHERE status IN ('queued', 'started')
                          AND name IN (${buildTypeInClause(DOWNLOAD_COMMAND_NAMES)})
                    `).get(...DOWNLOAD_COMMAND_NAMES) as { queue_order?: number | null } | undefined;
                    queueOrder = (liveTail?.queue_order ?? 0) + QUEUE_RANK_STEP;
                }
            }

            db.prepare(`
                UPDATE commands
                SET status = 'queued', error = NULL, progress = 0, queue_order = ?,
                    started_at = NULL, completed_at = NULL, updated_at = CURRENT_TIMESTAMP,
                    attempts = 0, attempt = 0, worker_id = NULL, heartbeat_at = NULL,
                    last_progress_at = NULL, progress_phase = NULL, progress_current = NULL,
                    progress_total = NULL, lease_expires_at = NULL, blocked_reason = NULL,
                    retry_after = NULL, last_retry_reason = NULL,
                    payload = json_remove(COALESCE(payload, '{}'), '$.downloadState', '$.cancelRequested')
                WHERE id = ?
            `).run(queueOrder, id);
        });
        retryCommand();
        const job = this.get(id);
        if (job) appEvents.emit(AppEvent.COMMAND_UPDATED, { id, type: job.name, status: 'queued', progress: 0 } as CommandEventPayload);
    }

    /**
     * Return a pause-interrupted download to its exact durable queue position.
     *
     * A queue pause is not a failed attempt and not a user-requested retry:
     * preserve attempts, queue_order, priority, trigger, and resumable download
     * state. Only the transient running claim is released.
     */
    static requeuePausedDownload(id: number, workerId?: string): boolean {
        const ownershipClause = workerId ? "AND worker_id = ?" : "";
        const params: Array<string | number> = [id, ...DOWNLOAD_COMMAND_NAMES];
        if (workerId) params.push(workerId);
        const result = db.prepare(`
            UPDATE commands
            SET
                status = 'queued',
                started_at = NULL,
                completed_at = NULL,
                error = NULL,
                worker_id = NULL,
                heartbeat_at = NULL,
                lease_expires_at = NULL,
                blocked_reason = NULL,
                payload = json_set(
                    COALESCE(payload, '{}'),
                    '$.downloadState.state', 'paused',
                    '$.downloadState.statusMessage', 'Paused by user'
                ),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
              AND status = 'started'
              AND name IN (${buildTypeInClause(DOWNLOAD_COMMAND_NAMES)})
              ${ownershipClause}
        `).run(...params);
        if (result.changes === 0) return false;

        clearCommandUpdateThrottle(id);
        const job = this.get(id);
        if (job) {
            appEvents.emit(AppEvent.COMMAND_UPDATED, {
                id,
                type: job.name,
                status: 'queued',
                progress: job.progress,
                payload: job.payload,
            } as CommandEventPayload);
        }
        return true;
    }

    /**
     * Recover one infrastructure-interrupted non-download attempt. Ownership is
     * part of the UPDATE predicate so two watchdog signals, or a late worker
     * result racing recovery, can produce only one state transition.
     */
    static recoverOwnedCommand(options: {
        id: number;
        workerId: string;
        reason: string;
        maxAttempts: number;
        retryDelayMs: number;
        now?: Date;
    }): CommandLeaseRecoveryResult {
        const now = options.now ?? new Date();
        const nowTimestamp = leaseTimestamp(now);
        const retryAfter = leaseTimestamp(new Date(now.getTime() + Math.max(0, options.retryDelayMs)));
        const maxAttempts = Math.max(1, Math.floor(options.maxAttempts));

        const recover = db.transaction((): CommandLeaseRecoveryResult => {
            const current = db.prepare(`
                SELECT attempt
                FROM commands
                WHERE id = ? AND status = 'started' AND worker_id = ?
            `).get(options.id, options.workerId) as { attempt: number } | undefined;
            if (!current) {
                return { outcome: "not-owner", attempt: 0, retryAfter: null };
            }

            const attempt = Number(current.attempt) || 0;
            if (attempt >= maxAttempts) {
                const poisonError = `Command stopped after ${attempt} execution attempt(s): ${options.reason}`;
                const result = db.prepare(`
                    UPDATE commands
                    SET
                        status = 'failed',
                        error = ?,
                        completed_at = ?,
                        updated_at = ?,
                        progress_phase = 'failed',
                        blocked_reason = 'poisoned command',
                        lease_expires_at = NULL,
                        retry_after = NULL,
                        last_retry_reason = ?
                    WHERE id = ? AND status = 'started' AND worker_id = ?
                `).run(
                    poisonError,
                    nowTimestamp,
                    nowTimestamp,
                    options.reason,
                    options.id,
                    options.workerId,
                );
                if (result.changes === 0) {
                    return { outcome: "not-owner", attempt, retryAfter: null };
                }
                return { outcome: "failed", attempt, retryAfter: null };
            }

            const result = db.prepare(`
                UPDATE commands
                SET
                    status = 'queued',
                    started_at = NULL,
                    completed_at = NULL,
                    updated_at = ?,
                    progress = 0,
                    progress_phase = 'retry scheduled',
                    progress_current = 0,
                    progress_total = 100,
                    worker_id = NULL,
                    heartbeat_at = NULL,
                    lease_expires_at = NULL,
                    blocked_reason = 'retry scheduled',
                    retry_after = ?,
                    last_retry_reason = ?,
                    error = ?
                WHERE id = ? AND status = 'started' AND worker_id = ?
            `).run(
                nowTimestamp,
                retryAfter,
                options.reason,
                options.reason,
                options.id,
                options.workerId,
            );
            if (result.changes === 0) {
                return { outcome: "not-owner", attempt, retryAfter: null };
            }
            return { outcome: "requeued", attempt, retryAfter };
        });

        const outcome = recover();
        if (outcome.outcome !== "not-owner") {
            clearCommandOverlay(options.id);
            clearCommandUpdateThrottle(options.id);
            const job = this.get(options.id);
            if (job) {
                appEvents.emit(AppEvent.COMMAND_UPDATED, {
                    id: options.id,
                    type: job.name,
                    status: job.status,
                    progress: job.progress,
                    payload: job.payload,
                    error: job.error,
                } as CommandEventPayload);
            }
        }
        return outcome;
    }

    /**
     * Put a checkpointed file command back on the queue without spending the
     * infrastructure attempt budget and without zeroing its progress.
     * `prepare` reclaims in-flight file rows in this same transaction.
     * A null prepare result means the command is not checkpoint-resumable.
     */
    static requeueFromCheckpoint(options: {
        id: number;
        workerId: string;
        reason: string;
        now?: Date;
        prepare: () => {
            progress: number;
            progressCurrent: number;
            progressTotal: number;
            description: string;
            settled: number;
            total: number;
            skippedFiles: number;
        } | null;
    }): CommandLeaseRecoveryResult | { outcome: "not-checkpoint"; attempt: number; retryAfter: null } {
        const now = options.now ?? new Date();
        const nowTimestamp = leaseTimestamp(now);
        const resume = db.transaction((): CommandLeaseRecoveryResult | { outcome: "not-checkpoint"; attempt: number; retryAfter: null } => {
            const current = db.prepare(`
                SELECT attempt, payload
                FROM commands
                WHERE id = ? AND status = 'started' AND worker_id = ?
            `).get(options.id, options.workerId) as { attempt: number; payload: string } | undefined;
            if (!current) return { outcome: "not-owner", attempt: 0, retryAfter: null };
            const display = options.prepare();
            if (!display) return { outcome: "not-checkpoint", attempt: Number(current.attempt) || 0, retryAfter: null };
            const parsed = safeParsePayload(current.payload, options.id);
            const count = nextFileCheckpointResumeCount(parsed.restartResume, display.settled);
            const payload = {
                ...parsed,
                description: display.description,
                restartResume: {
                    version: 1 as const,
                    reason: options.reason,
                    settled: display.settled,
                    total: display.total,
                    skippedFiles: display.skippedFiles,
                    count,
                },
            };
            if (count >= FILE_CHECKPOINT_COMMAND_STALL_LIMIT) {
                const stalled = db.prepare(`
                    UPDATE commands
                    SET
                        status = 'failed',
                        error = ?,
                        completed_at = ?,
                        updated_at = ?,
                        progress_phase = 'failed',
                        blocked_reason = ?,
                        lease_expires_at = NULL,
                        retry_after = NULL,
                        last_retry_reason = ?,
                        payload = ?
                    WHERE id = ? AND status = 'started' AND worker_id = ?
                `).run(
                    fileCheckpointCommandStallError(count),
                    nowTimestamp,
                    nowTimestamp,
                    FILE_CHECKPOINT_COMMAND_STALL_REASON,
                    options.reason,
                    JSON.stringify(payload),
                    options.id,
                    options.workerId,
                );
                if (stalled.changes === 0) return { outcome: "not-owner", attempt: Number(current.attempt) || 0, retryAfter: null };
                return { outcome: "failed", attempt: Number(current.attempt) || 0, retryAfter: null };
            }
            const result = db.prepare(`
                UPDATE commands
                SET
                    status = 'queued',
                    completed_at = NULL,
                    updated_at = ?,
                    progress = ?,
                    progress_phase = ?,
                    progress_current = ?,
                    progress_total = ?,
                    worker_id = NULL,
                    heartbeat_at = NULL,
                    lease_expires_at = NULL,
                    blocked_reason = ?,
                    retry_after = NULL,
                    last_retry_reason = ?,
                    error = NULL,
                    payload = ?
                WHERE id = ? AND status = 'started' AND worker_id = ?
            `).run(
                nowTimestamp,
                display.progress,
                FILE_CHECKPOINT_RESUME_PHASE,
                display.progressCurrent,
                display.progressTotal,
                FILE_CHECKPOINT_RESUME_PHASE,
                options.reason,
                JSON.stringify(payload),
                options.id,
                options.workerId,
            );
            if (result.changes === 0) return { outcome: "not-owner", attempt: Number(current.attempt) || 0, retryAfter: null };
            return { outcome: "requeued", attempt: Number(current.attempt) || 0, retryAfter: null };
        });
        const outcome = resume();
        if (outcome.outcome === "requeued" || outcome.outcome === "failed") {
            clearCommandOverlay(options.id);
            clearCommandUpdateThrottle(options.id);
            const job = this.get(options.id);
            if (job) {
                appEvents.emit(AppEvent.COMMAND_UPDATED, {
                    id: options.id,
                    type: job.name,
                    status: job.status,
                    progress: job.progress,
                    payload: job.payload,
                    error: job.error,
                } as CommandEventPayload);
                if (outcome.outcome === "requeued") {
                    console.log(`[CommandQueue] Resumed command #${options.id} (${job.name}) from its file checkpoint: ${job.payload?.description ?? options.reason}`);
                } else {
                    console.warn(`[CommandQueue] Failed command #${options.id} (${job.name}) after ${FILE_CHECKPOINT_COMMAND_STALL_LIMIT} restarts with no checkpoint progress`);
                }
            }
        }
        return outcome;
    }

    /**
     * Deterministically recover attempts left `started` by a process restart.
     * There are no live workers at executor startup, so a NULL legacy owner is
     * also safe to recover. Attempt and reason evidence remain persisted.
     * Checkpointed file commands are requeued from their plan instead of
     * poison-failed when `prepareCheckpoint` returns a display.
     */
    static recoverInterruptedJobsByTypes(options: {
        types: readonly CommandName[];
        reason: string;
        maxAttempts: number;
        resolveMaxAttempts?: (name: CommandName) => number;
        prepareCheckpoint?: (row: { id: number; name: CommandName }) => {
            progress: number;
            progressCurrent: number;
            progressTotal: number;
            description: string;
            settled: number;
            total: number;
            skippedFiles: number;
        } | null;
        retryDelayMs?: number;
        now?: Date;
    }): { requeued: number; failed: number } {
        if (options.types.length === 0) return { requeued: 0, failed: 0 };
        const rows = db.prepare(`
            SELECT id, name, worker_id, attempt, started_at, last_progress_at, progress
            FROM commands
            WHERE status = 'started'
              AND name IN (${buildTypeInClause(options.types)})
            ORDER BY id ASC
        `).all(...options.types) as Array<{
            id: number;
            name: CommandName;
            worker_id: string | null;
            attempt: number;
            started_at: string | null;
            last_progress_at: string | null;
            progress: number | null;
        }>;

        let requeued = 0;
        let failed = 0;
        for (const row of rows) {
            const restartOwner = row.worker_id || `restart-recovery:${row.id}`;
            if (!row.worker_id) {
                db.prepare(`
                    UPDATE commands
                    SET worker_id = ?
                    WHERE id = ? AND status = 'started' AND worker_id IS NULL
                `).run(restartOwner, row.id);
            }
            const resumed = options.prepareCheckpoint
                ? this.requeueFromCheckpoint({
                    id: row.id,
                    workerId: restartOwner,
                    reason: options.reason,
                    now: options.now,
                    prepare: () => options.prepareCheckpoint!(row),
                })
                : null;
            const startedMs = row.started_at ? parseSqliteDate(row.started_at) : NaN;
            const progressMs = row.last_progress_at ? parseSqliteDate(row.last_progress_at) : NaN;
            const madeProgress = isProgressResumableMaintenanceCommand(row.name) && (
                (Number.isFinite(startedMs) && Number.isFinite(progressMs) && progressMs > startedMs)
                || (Number(row.progress) || 0) > 0
            );
            if ((!resumed || resumed.outcome === "not-checkpoint") && madeProgress) {
                // Forward progress proved this maintenance pass is healthy; only
                // consecutive restarts without progress should trip the cap.
                db.prepare(`
                    UPDATE commands
                    SET attempt = 0
                    WHERE id = ? AND status = 'started' AND worker_id = ?
                `).run(row.id, restartOwner);
            }
            const result = resumed && resumed.outcome !== "not-checkpoint"
                ? resumed
                : this.recoverOwnedCommand({
                    id: row.id,
                    workerId: restartOwner,
                    reason: options.reason,
                    maxAttempts: options.resolveMaxAttempts?.(row.name) ?? options.maxAttempts,
                    retryDelayMs: options.retryDelayMs ?? 0,
                    now: options.now,
                });
            if (result.outcome === "requeued") requeued += 1;
            if (result.outcome === "failed") failed += 1;
        }
        return { requeued, failed };
    }

    static findStaleExecutionLeases(options: {
        types: readonly CommandName[];
        now?: Date;
        noProgressMs?: number;
        resolveNoProgressMs?: (name: CommandName) => number;
    }): StaleCommandLease[] {
        if (options.types.length === 0) return [];
        const now = options.now ?? new Date();

        // If the SQLite write gate is actively held, or was contended within
        // the grace window, no worker can renew leases or update progress.
        // Known waits on SQLite admission count as life, not hung workers.
        if (isSqliteWriteGateContended(now.getTime())) {
            return [];
        }

        const rows = db.prepare(`
            SELECT
                id, name, worker_id, attempt, heartbeat_at, last_progress_at,
                lease_expires_at, blocked_reason, payload
            FROM commands
            WHERE status = 'started'
              AND worker_id IS NOT NULL
              AND name IN (${buildTypeInClause(options.types)})
            ORDER BY COALESCE(lease_expires_at, last_progress_at) ASC, id ASC
        `).all(...options.types) as Array<{
            id: number;
            name: CommandName;
            worker_id: string;
            attempt: number;
            heartbeat_at: string | null;
            last_progress_at: string | null;
            lease_expires_at: string | null;
            blocked_reason: string | null;
            payload: string | null;
        }>;

        const requestState = providerRequestState();

        return rows.flatMap((row): StaleCommandLease[] => {
            // Lidarr TrackedDownload stays Completed while Organize/Rename
            // holds disk. A blocked import slot is parked work, not a hung
            // execution — killing it poisons finished downloads.
            if (row.blocked_reason) return [];

            const parsedPayload = safeParsePayload(row.payload);
            const provider = typeof parsedPayload?.provider === "string"
                ? (parsedPayload.provider.trim().toLowerCase() || undefined)
                : undefined;
            const inRateLimitBackoff = provider != null && requestState.isRateLimited(provider, now.getTime());

            // A command sitting out a provider rate-limit retry after is in a
            // known legitimate wait, not hung execution.
            if (inRateLimitBackoff) return [];

            const noProgressMs = Math.max(
                0,
                options.noProgressMs
                    ?? options.resolveNoProgressMs?.(row.name)
                    ?? 0,
            );
            const progressStopped = noProgressMs > 0
                && row.last_progress_at != null
                && parseSqliteDate(row.last_progress_at) <= now.getTime() - noProgressMs;

            const hasLiveHeartbeat = CommandWorkerPool.hasLiveWorkerHeartbeat(row.id, undefined, now.getTime());
            const leaseExpired = !hasLiveHeartbeat
                && row.lease_expires_at != null
                && parseSqliteDate(row.lease_expires_at) <= now.getTime();

            // An execution lease is NOT considered expired if the command has made recent progress.
            // When noProgressMs is configured (e.g. up to 4 hours for RetagArtist), active progress
            // proves the worker is alive and progressing even if heartbeat DB writes were delayed.
            const hasRecentProgress = noProgressMs > 0
                && row.last_progress_at != null
                && parseSqliteDate(row.last_progress_at) > now.getTime() - noProgressMs;

            const isStaleLease = leaseExpired && !hasRecentProgress;

            if (!isStaleLease && !progressStopped) return [];
            return [{
                id: row.id,
                name: row.name,
                workerId: row.worker_id,
                attempt: Number(row.attempt) || 0,
                reason: isStaleLease ? "lease expired" : "progress stopped",
                heartbeatAt: row.heartbeat_at,
                lastProgressAt: row.last_progress_at,
                leaseExpiresAt: row.lease_expires_at,
            }];
        });
    }

    static getLeaseMetrics(options: {
        types: readonly CommandName[];
        noProgressMs?: number;
        resolveNoProgressMs?: (name: CommandName) => number;
        now?: Date;
    }): CommandLeaseMetrics {
        if (options.types.length === 0) {
            return {
                started: 0,
                expiredLeases: 0,
                retryScheduled: 0,
                noProgress: 0,
                oldestHeartbeatAgeMs: null,
                oldestEligibleQueuedAgeMs: null,
            };
        }
        const now = options.now ?? new Date();
        const nowTimestamp = leaseTimestamp(now);
        const noProgressMs = Math.max(0, options.noProgressMs ?? 0);
        const cutoff = leaseTimestamp(new Date(now.getTime() - noProgressMs));
        const row = db.prepare(`
            SELECT
                SUM(CASE WHEN status = 'started' THEN 1 ELSE 0 END) AS started,
                SUM(CASE
                    WHEN status = 'started'
                     AND lease_expires_at IS NOT NULL
                     AND julianday(lease_expires_at) <= julianday(?)
                    THEN 1 ELSE 0 END
                ) AS expired_leases,
                SUM(CASE
                    WHEN status = 'queued'
                     AND retry_after IS NOT NULL
                     AND julianday(retry_after) > julianday(?)
                    THEN 1 ELSE 0 END
                ) AS retry_scheduled,
                SUM(CASE
                    WHEN status = 'started'
                     AND ? > 0
                     AND last_progress_at IS NOT NULL
                     AND julianday(last_progress_at) <= julianday(?)
                     AND blocked_reason IS NULL
                    THEN 1 ELSE 0 END
                ) AS no_progress,
                MIN(CASE WHEN status = 'started' THEN heartbeat_at END) AS oldest_heartbeat_at,
                MIN(CASE
                    WHEN status = 'queued'
                     AND (retry_after IS NULL OR julianday(retry_after) <= julianday(?))
                    THEN created_at END
                ) AS oldest_eligible_created_at
            FROM commands INDEXED BY idx_commands_active
            WHERE name IN (${buildTypeInClause(options.types)})
              AND status IN ('queued', 'started')
        `).get(
            nowTimestamp,
            nowTimestamp,
            noProgressMs,
            cutoff,
            nowTimestamp,
            ...options.types,
        ) as {
            started: number | null;
            expired_leases: number | null;
            retry_scheduled: number | null;
            no_progress: number | null;
            oldest_heartbeat_at: string | null;
            oldest_eligible_created_at: string | null;
        };

        const ageMs = (timestamp: string | null): number | null => {
            if (!timestamp) return null;
            const parsed = Date.parse(timestamp.includes("T") ? timestamp : `${timestamp.replace(" ", "T")}Z`);
            return Number.isFinite(parsed) ? Math.max(0, now.getTime() - parsed) : null;
        };
        return {
            started: Number(row.started) || 0,
            expiredLeases: Number(row.expired_leases) || 0,
            retryScheduled: Number(row.retry_scheduled) || 0,
            noProgress: options.resolveNoProgressMs
                ? this.findStaleExecutionLeases({
                    types: options.types,
                    now,
                    noProgressMs: options.noProgressMs,
                    resolveNoProgressMs: options.resolveNoProgressMs,
                }).filter((command) => command.reason === "progress stopped").length
                : Number(row.no_progress) || 0,
            oldestHeartbeatAgeMs: ageMs(row.oldest_heartbeat_at),
            oldestEligibleQueuedAgeMs: ageMs(row.oldest_eligible_created_at),
        };
    }

    /**
     * Re-queue stale processing jobs that have not advanced for a configured duration.
     *
     * Disabled when olderThanMs <= 0.
     */
    static requeue(options: {
        typePattern?: string;
        olderThanMs: number;
        note?: string;
        excludeIds?: number[];
    }): number {
        const {
            typePattern = '%',
            olderThanMs,
            note = 'Stale processing job re-queued',
            excludeIds = [],
        } = options;

        if (!Number.isFinite(olderThanMs) || olderThanMs <= 0) {
            return 0;
        }

        const staleSeconds = Math.max(1, Math.floor(olderThanMs / 1000));
        const ageModifier = `-${staleSeconds} seconds`;

        const excludeClause = excludeIds.length > 0
            ? ` AND id NOT IN(${excludeIds.map(() => '?').join(',')})`
            : '';

        const params: Array<string | number> = [note, typePattern, ageModifier, ...excludeIds];

        const result = db.prepare(`
            UPDATE commands
            SET
                status = 'queued',
                started_at = NULL,
                completed_at = NULL,
                progress = 0,
                error = CASE WHEN error IS NULL OR error = '' THEN ? ELSE error END,
                payload = json_remove(COALESCE(payload, '{}'), '$.downloadState'),
                updated_at = CURRENT_TIMESTAMP
            WHERE status = 'started'
              AND name LIKE ?
              AND COALESCE(started_at, updated_at, created_at) <= datetime('now', ?)
              ${excludeClause}
        `).run(...params);

        return result.changes;
    }

    static getStats() {
        return db.prepare(`
            SELECT name, status, COUNT(*) as count 
            FROM commands 
            GROUP BY name, status
    `).all();
    }

    static clearCompleted() {
        db.prepare("DELETE FROM commands WHERE status IN ('completed', 'cancelled')").run();
        appEvents.emit(AppEvent.QUEUE_CLEARED);
    }

    static clearFinishedByTypes(types: string[], beforeCommandId?: number) {
        if (types.length === 0) {
            return;
        }

        if (beforeCommandId !== undefined && (!Number.isSafeInteger(beforeCommandId) || beforeCommandId < 1)) {
            throw new Error("History cutoff must be a positive command ID");
        }
        const placeholders = types.map(() => '?').join(',');
        db.prepare(`
            DELETE FROM commands
            WHERE name IN (${placeholders}) AND status IN ('completed', 'failed', 'cancelled')
            ${beforeCommandId === undefined ? "" : "AND id <= ?"}
        `).run(...types, ...(beforeCommandId === undefined ? [] : [beforeCommandId]));
        appEvents.emit(AppEvent.QUEUE_CLEARED);
    }

    static reorderPendingJobs(
        commandIds: number[],
        options: {
            beforeJobId?: number;
            afterJobId?: number;
            position?: "top" | "bottom";
            types?: readonly CommandName[];
        } = {},
    ): number {
        const normalizedJobIds = commandIds.filter((commandId) => Number.isInteger(commandId) && commandId > 0);
        if (normalizedJobIds.length === 0) {
            throw new Error("Queue reorder requires one or more valid pending queue item ids.");
        }

        const distinctJobIds = Array.from(new Set(normalizedJobIds));
        if (distinctJobIds.length !== normalizedJobIds.length) {
            throw new Error("Queue reorder set contains duplicate queue item ids.");
        }

        const { beforeJobId, afterJobId, position } = options;
        const targetCount = Number(beforeJobId != null) + Number(afterJobId != null) + Number(position != null);
        if (targetCount !== 1 || (position != null && position !== "top" && position !== "bottom")) {
            throw new Error("Queue reorder requires exactly one target: beforeJobId, afterJobId, or position.");
        }

        const types = options.types ?? DOWNLOAD_COMMAND_NAMES;
        const movingSet = new Set(distinctJobIds);
        const anchorJobId = beforeJobId ?? afterJobId;
        if (anchorJobId == null || movingSet.has(anchorJobId)) {
            if (position == null) {
                throw new Error("Queue reorder anchor must be a different pending queue item.");
            }
        }

        const typeClause = buildTypeInClause(types);
        const movingClause = distinctJobIds.map(() => "?").join(",");
        const baseRemainingWhere = `
            status = 'queued'
            AND name IN (${typeClause})
            AND queue_order IS NOT NULL
            AND id NOT IN (${movingClause})
        `;
        const baseRemainingParams: Array<string | number> = [...types, ...distinctJobIds];
        const selectPrevious = db.prepare(`
            SELECT id, queue_order
            FROM commands
            WHERE ${baseRemainingWhere}
              AND queue_order < ?
            ORDER BY queue_order DESC, created_at DESC, id DESC
            LIMIT 1
        `);
        const selectNext = db.prepare(`
            SELECT id, queue_order
            FROM commands
            WHERE ${baseRemainingWhere}
              AND queue_order > ?
            ORDER BY queue_order ASC, created_at ASC, id ASC
            LIMIT 1
        `);
        const selectFirst = db.prepare(`
            SELECT id, queue_order
            FROM commands
            WHERE ${baseRemainingWhere}
            ORDER BY queue_order ASC, created_at ASC, id ASC
            LIMIT 1
        `);
        const selectLast = db.prepare(`
            SELECT id, queue_order
            FROM commands
            WHERE ${baseRemainingWhere}
            ORDER BY queue_order DESC, created_at DESC, id DESC
            LIMIT 1
        `);

        const tx = db.transaction(() => {
            // This no-op write deliberately happens before any validation read.
            // It serializes a reorder against enqueue/claim on other SQLite
            // connections, so the target is resolved from one authoritative
            // queue snapshot and the final ranks commit atomically.
            db.prepare(`
                UPDATE commands
                SET queue_order = queue_order
                WHERE id IN (${movingClause})
                  AND status = 'queued'
                  AND name IN (${typeClause})
            `).run(...distinctJobIds, ...types);

            const movingRows = db.prepare(`
                SELECT id, queue_order
                FROM commands
                WHERE id IN (${movingClause})
                  AND status = 'queued'
                  AND name IN (${typeClause})
            `).all(...distinctJobIds, ...types) as QueueRankRow[];
            const movingById = new Map(movingRows.map((row) => [row.id, row]));
            const movingInRequestedOrder = distinctJobIds
                .map((id) => movingById.get(id))
                .filter((row): row is QueueRankRow => row != null);
            if (movingInRequestedOrder.length !== distinctJobIds.length) {
                throw new Error("Only pending download queue items can be reordered.");
            }

            let previousRow: QueueRankRow | undefined;
            let nextRow: QueueRankRow | undefined;
            if (position === "top") {
                nextRow = selectFirst.get(...baseRemainingParams) as QueueRankRow | undefined;
            } else if (position === "bottom") {
                previousRow = selectLast.get(...baseRemainingParams) as QueueRankRow | undefined;
            } else {
                const anchor = db.prepare(`
                    SELECT id, queue_order
                    FROM commands
                    WHERE id = ?
                      AND status = 'queued'
                      AND name IN (${typeClause})
                      AND queue_order IS NOT NULL
                `).get(anchorJobId, ...types) as QueueRankRow | undefined;
                if (!anchor) {
                    throw new Error("Queue reorder anchor is not in the pending download queue.");
                }

                if (beforeJobId != null) {
                    nextRow = anchor;
                    previousRow = selectPrevious.get(
                        ...baseRemainingParams,
                        anchor.queue_order,
                    ) as QueueRankRow | undefined;
                } else {
                    previousRow = anchor;
                    nextRow = selectNext.get(
                        ...baseRemainingParams,
                        anchor.queue_order,
                    ) as QueueRankRow | undefined;
                }
            }

            let ranks = allocateLiveSafeDownloadQueueRanks(
                previousRow?.queue_order ?? null,
                nextRow?.queue_order ?? null,
                movingInRequestedOrder.length,
            );
            let rowsToRank: QueueRankRow[] = movingInRequestedOrder;

            if (!ranks) {
                // Floating-point rank space can only be exhausted after many
                // repeated inserts at exactly one boundary. Re-space a bounded
                // local window rather than rewriting the whole pending queue.
                const previousWindow = previousRow
                    ? db.prepare(`
                        SELECT id, queue_order
                        FROM commands
                        WHERE ${baseRemainingWhere}
                          AND queue_order <= ?
                        ORDER BY queue_order DESC, created_at DESC, id DESC
                        LIMIT ?
                    `).all(
                        ...baseRemainingParams,
                        previousRow.queue_order,
                        QUEUE_REBALANCE_WINDOW,
                    ) as QueueRankRow[]
                    : [];
                const nextWindow = nextRow
                    ? db.prepare(`
                        SELECT id, queue_order
                        FROM commands
                        WHERE ${baseRemainingWhere}
                          AND queue_order >= ?
                        ORDER BY queue_order ASC, created_at ASC, id ASC
                        LIMIT ?
                    `).all(
                        ...baseRemainingParams,
                        nextRow.queue_order,
                        QUEUE_REBALANCE_WINDOW,
                    ) as QueueRankRow[]
                    : [];
                previousWindow.reverse();

                const localRows = [...previousWindow, ...nextWindow]
                    .filter((row, index, rows) => rows.findIndex((candidate) => candidate.id === row.id) === index);
                const insertionIndex = previousRow
                    ? localRows.findIndex((row) => row.id === previousRow?.id) + 1
                    : 0;
                rowsToRank = [
                    ...localRows.slice(0, insertionIndex),
                    ...movingInRequestedOrder,
                    ...localRows.slice(insertionIndex),
                ];

                const firstLocalRank = localRows[0]?.queue_order ?? null;
                const lastLocalRank = localRows.at(-1)?.queue_order ?? null;
                const outsidePrevious = firstLocalRank == null
                    ? undefined
                    : selectPrevious.get(...baseRemainingParams, firstLocalRank) as QueueRankRow | undefined;
                const outsideNext = lastLocalRank == null
                    ? undefined
                    : selectNext.get(...baseRemainingParams, lastLocalRank) as QueueRankRow | undefined;
                ranks = allocateLiveSafeDownloadQueueRanks(
                    outsidePrevious?.queue_order ?? null,
                    outsideNext?.queue_order ?? null,
                    rowsToRank.length,
                );
                if (!ranks) {
                    throw new Error("Queue rank space is exhausted around the requested position; retry after queue activity changes.");
                }
            }

            const minimumRankRow = db.prepare(`
                SELECT MIN(queue_order) AS minimumRank
                FROM commands
                WHERE status IN ('queued', 'started')
                  AND name IN (${typeClause})
                  AND queue_order IS NOT NULL
            `).get(...types) as { minimumRank?: number | null } | undefined;
            const minimumRank = minimumRankRow?.minimumRank ?? 0;
            const parkRank = db.prepare(`
                UPDATE commands
                SET queue_order = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'queued'
            `);
            rowsToRank.forEach((row, index) => {
                parkRank.run(
                    minimumRank - (QUEUE_RANK_STEP * (index + 1)),
                    row.id,
                );
            });
            rowsToRank.forEach((row, index) => {
                parkRank.run(ranks?.[index], row.id);
            });

            return movingInRequestedOrder.length;
        });

        const changed = tx();
        // A reorder changes queue membership order but no single command's status,
        // so nothing else fires. Without this, the query service keeps serving its
        // cached snapshot and the client never refetches — the drag appears to do
        // nothing. QUEUE_CLEARED invalidates the server snapshot and reaches the
        // client as `queue.cleared`, prompting an immediate refetch in the new order.
        appEvents.emit(AppEvent.QUEUE_CLEARED);
        return changed;
    }

    /**
     * Get job by ID
     */
    static get(id: number): CommandModel | null {
        const job = db.prepare(`SELECT * FROM commands WHERE id = ? `).get(id) as any;

        if (!job) return null;

        return applyOverlay(hydrateJobRow(job as { name: string; payload: unknown; id: number } & Record<string, unknown>));
    }

    /**
     * Delete a specific job by ID
     */
    static deleteCommand(id: number) {
        const job = this.get(id);
        db.prepare("DELETE FROM commands WHERE id = ?").run(id);
        if (job) appEvents.emit(AppEvent.COMMAND_DELETED, { id, type: job.name, status: job.status, progress: job.progress } as CommandEventPayload);
    }
}

