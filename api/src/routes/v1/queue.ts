import { getEnabledDownloadLibrarySlots } from "../../services/download/download-library-slots.js";
import { CommandTrigger } from "../../services/commands/command-trigger.js";
import { db, isSqliteBusyError, type SyncWriteWork, withSqliteWriteGate } from "../../database.js";
import express, { Request, Response, Router } from 'express';
import {AnyCommandBody, CommandStatus} from "../../services/commands/command-model.js";
import {NON_DOWNLOAD_COMMAND_NAMES, CommandNames, CommandName} from "../../services/commands/command-names.js";
import {CommandQueueManager} from "../../services/commands/command-queue-manager.js";
import { downloadProcessor } from '../../services/download/download-processor.js';
import { downloadEvents } from '../../services/download/download-events.js';
import { authMiddleware } from '../../middleware/auth.js';
import { aggregateProviderAuthStatus } from '../auth.js';
import { buildStreamingMediaUrl, getDefaultStreamingSource, parseStreamingUrl, type DownloadMediaType } from '../../services/download/download-routing.js';
import { assertSafeDownloadResourceId } from '../../services/download/download-path-safety.js';
import { runRead } from "../../services/database/read-workers.js";
import { DownloadQueueQueryService } from '../../services/download/download-queue-query-service.js';
import { DownloadWaitQueue } from '../../services/download/download-wait-queue.js';
import { retryDownloadQueueItem } from '../../services/download/download-queue-retry.js';
import { retryAuthFailedAlbums } from '../../services/download/download-auth-retry.js';
import { looksLikeMusicBrainzMbid } from '../../services/metadata/provider-track-resolver.js';
import { findTrackOffer, queueTrackDownload, type TrackOffer } from '../../services/music/track-download-service.js';
import { streamingProviderManager } from '../../services/providers/index.js';
import { resolvePreferredVideoOffer, resolveRequestedVideoOffer } from '../../services/music/video-offer-resolver.js';
import { queueDownloadMissingPass } from '../../services/commands/scheduler.js';
import { ACTIVITY_FILTERS, getActivityPage } from '../../services/commands/command-history.js';
import { getCommandTypesForQueueCategory, type CommandQueueCategory } from '../../services/commands/command-registry.js';
import { parseActivityFilters, parseListPagination } from '../../utils/activity-query.js';
import { parseQueueHistoryFilters } from '../../utils/queue-history-query.js';
import {
  rejectUnknownKeys,
  getObjectBody,
  getOptionalIdentifier,
  getOptionalInteger,
  getRequiredIdentifier,
  isRequestValidationError,
} from '../../utils/request-validation.js';

const router: Router = express.Router();

/** Same yield-and-retry budget as album/retag writes: ride out worker ingest locks. */
function runQueueUserWrite<T>(operation: SyncWriteWork<T>): Promise<T> {
  return withSqliteWriteGate(operation, "route:v1:queue");
}

function queueMutationHttpStatus(error: unknown): number {
  if (isSqliteBusyError(error)) return 503;
  const status = (error as { status?: number } | undefined)?.status;
  return status && status >= 400 && status < 600 ? status : 500;
}

// All queue routes require authentication
router.use(authMiddleware);

function getQueueRequestString(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function getQueueRequestStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const values = value
    .map((item) => getQueueRequestString(item))
    .filter((item): item is string => item !== null);

  return values.length > 0 ? values : undefined;
}

function normalizeDownloadMediaType(value: unknown): DownloadMediaType | null {
  const normalized = getQueueRequestString(value)?.toLowerCase();
  return normalized === 'track' || normalized === 'video' || normalized === 'album'
    ? normalized
    : null;
}

// --- ACTIVE DOWNLOAD QUEUE ENDPOINTS ---

/**
 * GET /api/v1/queue
 * List all active download queue items
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(1000, parseInt(String(req.query.limit || '100'), 10) || 100));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
    const cursor = getQueueRequestString(req.query.cursor) ?? undefined;
    const status = getQueueRequestString(req.query.status) ?? undefined;
    const provider = getQueueRequestString(req.query.provider) ?? undefined;
    const album = getQueueRequestString(req.query.album) ?? undefined;
    res.json(await DownloadQueueQueryService.getQueueAsync({
      limit,
      offset,
      cursor,
      status,
      provider,
      album,
    }));
  } catch (error: any) {
    console.error('[QUEUE-API] Error getting queue:', error);
    res.status(500).json({ error: 'Failed to get queue', message: error.message });
  }
});

const isStreamingService = (id: unknown): id is string =>
  streamingProviderManager.getAllStreamingProviders().some((provider) => provider.id === id);

/** The track as a playlist has it, for when nothing better is known. */
function trackOnList(value: unknown): TrackOffer | null {
  const { provider, providerTrackId } = (value ?? {}) as Record<string, unknown>;
  return typeof providerTrackId === "string" && isStreamingService(provider)
    ? { provider, providerTrackId, slot: "stereo", quality: null }
    : null;
}

/**
 * POST /api/v1/queue
 * Add a new item to the download queue
 */
router.post('/', async (req: Request, res: Response) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const url = getQueueRequestString(body.url);
    const requestedType = normalizeDownloadMediaType(body.type);
    const requestedProviderId = getQueueRequestString(body.providerId);

    const parsedUrl = url ? parseStreamingUrl(url) : null;
    const contentType = requestedType ?? parsedUrl?.type ?? 'track';
    const releaseGroupMbid = getQueueRequestString(body.releaseGroupMbid);
    let canonicalTrackMbid = getQueueRequestString(body.canonicalTrackMbid);
    let canonicalRecordingMbid = getQueueRequestString(body.canonicalRecordingMbid);
    let canonicalRecordingId = getQueueRequestString(body.canonicalRecordingId);
    let resolvedProviderId = requestedProviderId ?? parsedUrl?.sourceId ?? null;
    const requestedProvider = getQueueRequestString(body.provider) ?? parsedUrl?.streamingSource ?? null;
    let resolvedProvider = requestedProvider ?? getDefaultStreamingSource();
    let resolvedSlot = getQueueRequestString(body.slot);
    let resolvedQuality = getQueueRequestString(body.quality);

    if (contentType === 'track' && resolvedProviderId && looksLikeMusicBrainzMbid(resolvedProviderId)) {
      canonicalTrackMbid ||= resolvedProviderId;
      resolvedProviderId = null;
    }

    if (contentType === 'track' && !resolvedProviderId) {
      const offer = await findTrackOffer(
        { releaseGroupMbid, canonicalTrackMbid, canonicalRecordingMbid },
        { provider: requestedProvider, slot: resolvedSlot },
      ) ?? trackOnList(body.listedAs);
      if (offer) {
        resolvedProvider = offer.provider;
        resolvedProviderId = offer.providerTrackId;
        resolvedSlot = offer.slot;
        resolvedQuality = resolvedQuality ?? offer.quality;
      }
    }

    if (contentType === 'video' && !getEnabledDownloadLibrarySlots().video) {
      return res.status(409).json({
        error: 'music videos turned off',
        message: 'Turn on music videos in the settings first.',
      });
    }

    // A selected UI offer is an explicit (provider, providerId) pair and must
    // survive queueing unchanged. Only fall back to canonical-recording
    // resolution when that exact provider offer does not exist; provider ids
    // and integer Recordings ids can legitimately contain the same digits.
    if (contentType === 'video' && resolvedProviderId) {
      const offer = requestedProvider
        ? resolveRequestedVideoOffer(resolvedProvider, resolvedProviderId)
        : resolvePreferredVideoOffer(resolvedProviderId);
      if (offer) {
        resolvedProvider = offer.provider;
        resolvedProviderId = offer.providerId;
        resolvedQuality = resolvedQuality ?? offer.quality;
        canonicalRecordingId = canonicalRecordingId ?? offer.recordingId;
        canonicalRecordingMbid = canonicalRecordingMbid ?? offer.recordingMbid;
      } else {
        return res.status(409).json({
          error: 'provider match missing',
          message: 'This video was not found on a connected service yet.',
        });
      }
    }

    const requested = {
      type: contentType,
      releaseGroupMbid: releaseGroupMbid ?? undefined,
      canonicalTrackMbid: canonicalTrackMbid ?? undefined,
      canonicalRecordingId: canonicalRecordingId ?? undefined,
      canonicalRecordingMbid: canonicalRecordingMbid ?? undefined,
      slot: resolvedSlot ?? undefined,
      title: getQueueRequestString(body.title) ?? undefined,
      artist: getQueueRequestString(body.artist) ?? getQueueRequestString(body.artistName) ?? undefined,
      artists: getQueueRequestStringArray(body.artists),
      artistId: getQueueRequestString(body.artistId) ?? undefined,
      artist_id: getQueueRequestString(body.artist_id) ?? getQueueRequestString(body.artistId) ?? undefined,
      albumId: getQueueRequestString(body.albumId) ?? getQueueRequestString(body.releaseGroupMbid) ?? undefined,
      album_id: getQueueRequestString(body.album_id) ?? getQueueRequestString(body.albumId) ?? getQueueRequestString(body.releaseGroupMbid) ?? undefined,
      albumTitle: getQueueRequestString(body.albumTitle) ?? undefined,
      album_title: getQueueRequestString(body.album_title) ?? getQueueRequestString(body.albumTitle) ?? undefined,
      cover: getQueueRequestString(body.cover) ?? undefined,
      quality: resolvedQuality,
      description: getQueueRequestString(body.description) ?? undefined,
    };

    if (contentType === 'track' && !resolvedProviderId && releaseGroupMbid && (canonicalTrackMbid || canonicalRecordingMbid)) {
      const { connected } = await aggregateProviderAuthStatus(streamingProviderManager.getAllStreamingProviders());
      if (!connected) {
        return res.status(409).json({ error: 'no service connected', message: 'Connect a streaming service first.' });
      }
      const track = { releaseGroupMbid, canonicalTrackMbid, canonicalRecordingMbid };
      const commandId = await runQueueUserWrite(() => CommandQueueManager.push(
        CommandNames.FindTrack,
        { ...track, download: requested, description: `Find ${requested.title ?? 'track'}` },
        `${releaseGroupMbid}:${canonicalTrackMbid ?? canonicalRecordingMbid}`,
        1,
        CommandTrigger.Manual,
      ));
      return res.status(202).json({
        id: null,
        message: commandId === -1
          ? 'Your streaming services are already being searched for this track.'
          : 'Searching your streaming services for this track. It downloads when it is found.',
      });
    }

    if (!url && !requestedProviderId && !resolvedProviderId) {
      return res.status(400).json({
        error: 'Either url, providerId, or a resolvable canonical track is required',
      });
    }

    if (!resolvedProviderId) {
      return res.status(400).json({ error: 'Unable to determine providerId' });
    }

    try {
      resolvedProviderId = assertSafeDownloadResourceId(resolvedProviderId);
    } catch (error) {
      return res.status(400).json({
        error: 'Invalid providerId',
        message: error instanceof Error ? error.message : 'Provider resource ID is unsafe.',
      });
    }

    const payload = {
      ...requested,
      provider: resolvedProvider,
      providerId: resolvedProviderId,
      url: url || buildStreamingMediaUrl(contentType, resolvedProviderId, resolvedProvider),
    };

    const queueRefId = contentType === 'album' && payload.releaseGroupMbid && payload.slot
      ? `${payload.releaseGroupMbid}:${payload.slot}`
      : resolvedProviderId;
    const commandName = contentType === 'album'
      ? CommandNames.DownloadAlbum
      : CommandNames.DownloadVideo;
    const queued = await runQueueUserWrite(() => db.transaction(() => {
      if (contentType === 'track') {
        return queueTrackDownload({
          provider: resolvedProvider,
          providerTrackId: queueRefId,
          slot: resolvedSlot,
          quality: resolvedQuality,
        }, payload);
      }
      const result = DownloadWaitQueue.enqueue({
        refKey: queueRefId,
        mediaKind: contentType,
        commandName,
        provider: payload.provider,
        providerId: resolvedProviderId,
        artistId: payload.artist_id ?? payload.artistId ?? null,
        albumId: payload.album_id ?? payload.albumId ?? payload.releaseGroupMbid ?? null,
        title: payload.title ?? null,
        artist: payload.artist ?? null,
        cover: payload.cover ?? null,
        quality: payload.quality ?? null,
        slot: payload.slot ?? null,
        payload: {
          ...payload,
          type: contentType,
        },
        position: 'front',
      });
      if (contentType === 'video' && canonicalRecordingId && payload.provider) {
        const preferredOfferKey = JSON.stringify([
          payload.provider.trim().toLowerCase(),
          resolvedProviderId,
        ]);
        db.prepare(`
          UPDATE LibraryVideos
          SET preferred_offer_key = ?, updated_at = CURRENT_TIMESTAMP
          WHERE video_recording_id = ?
        `).run(preferredOfferKey, canonicalRecordingId);
      }
      return result;
    })());

    // Trigger queue processing if not already running
    downloadProcessor.processQueue().catch(err => {
      console.error('[QUEUE-API] Error triggering queue processing:', err);
    });

    res.json({ id: queued.id, message: queued.created ? 'Added to download queue' : 'Already in download queue' });
  } catch (error: any) {
    console.error('[QUEUE-API] Error adding to queue:', error);
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to add to queue', message: error.message });
  }
});

/**
 * DELETE /api/v1/queue/:id
 * Delete/cancel a specific queue item
 */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const queueItemId = parseInt(String(id), 10);

    if (isNaN(queueItemId)) {
      return res.status(400).json({ error: 'Invalid job ID' });
    }

    const wait = await runQueueUserWrite(() => DownloadWaitQueue.get(queueItemId));
    if (!wait) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const commandId = wait.command_id;
    const job = commandId != null ? CommandQueueManager.get(commandId) : null;
    const wasStarted = job?.status === 'started';

    if (job && (job.status === 'queued' || wasStarted)) {
      const CANCEL_WAIT_MS = 2_500;
      await Promise.race([
        // Download commands run in the dedicated download worker. Their
        // worker_id is an execution lease, not a CommandWorkerPool thread id.
        // Routing these through CommandWorkerPool.abortCommand left the real
        // provider process running while its database rows were deleted.
        downloadProcessor.cancelJob(commandId!),
        new Promise<void>((resolve) => {
          setTimeout(resolve, CANCEL_WAIT_MS);
        }),
      ]);

      const afterCancel = CommandQueueManager.get(commandId!);
      if (wasStarted && afterCancel?.status === 'started') {
        if (afterCancel.payload?.importCancellationRequested) {
          return res.status(202).json({
            message: 'Cancellation requested',
            cancellationRequested: true,
          });
        }
        return res.status(503).json({
          error: 'Cancel did not complete while download worker is busy or restarting; try again shortly',
        });
      }
    }

    await runQueueUserWrite(() => db.transaction(() => {
      // A started attempt may still be unwinding provider/import work after the
      // cancellation request. Keep its cancelled command row as the ownership
      // barrier and activity record; deleting it underneath the worker creates
      // late-write races. Unstarted commands have no owner and can be removed.
      if (commandId != null && !wasStarted) {
        CommandQueueManager.deleteCommand(commandId);
      }
      DownloadWaitQueue.remove(queueItemId);
    })());
    res.json({ message: 'Job deleted' });
  } catch (error: any) {
    console.error('[QUEUE-API] Error deleting job:', error);
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to delete job', message: error.message });
  }
});

/**
 * POST /api/v1/queue/retry-auth-failures
 * Put albums that failed because a provider login expired back on the queue.
 */
router.post('/retry-auth-failures', async (req: Request, res: Response) => {
  try {
    const body = getObjectBody(req.body ?? {});
    rejectUnknownKeys(body, ['days']);
    const days = getOptionalInteger(body, 'days');
    if (days !== undefined && (days < 1 || days > 90)) {
      return res.status(400).json({ error: 'days must be between 1 and 90' });
    }
    const result = await runQueueUserWrite(() => retryAuthFailedAlbums(days));
    void downloadProcessor.processQueue().catch((error) => {
      console.error('[QUEUE-API] Error resuming auth-failed albums:', error);
    });
    res.json(result);
  } catch (error: any) {
    if (isRequestValidationError(error)) return res.status(400).json({ error: error.message });
    console.error('[QUEUE-API] Error retrying auth failures:', error);
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to retry auth failures', message: error.message });
  }
});

/**
 * POST /api/v1/queue/:id/retry
 * Retry a failed download queue item
 */
router.post('/:id/retry', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const queueItemId = parseInt(String(id), 10);

    if (isNaN(queueItemId)) {
      return res.status(400).json({ error: 'Invalid job ID' });
    }

    const source = req.query.source ?? "queue";
    if (source !== "queue" && source !== "history") {
      return res.status(400).json({ error: "Invalid retry source" });
    }
    const result = await runQueueUserWrite(() => retryDownloadQueueItem(queueItemId, source));
    return res.status(result.status).json(result.body);
  } catch (error: any) {
    console.error('[QUEUE-API] Error retrying job:', error);
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to retry job', message: error.message });
  }
});

/**
 * GET /api/v1/queue/status
 * Get active download queue status (isPaused, processing, currentItem)
 */
router.get('/status', async (_req: Request, res: Response) => {
  try {
    res.json(await DownloadQueueQueryService.getQueueStatus());
  } catch (error: any) {
    console.error('[QUEUE-API] Error getting status:', error);
    res.status(500).json({ error: 'Failed to get status', message: error.message });
  }
});

/**
 * GET /api/v1/queue/history
 * Get history of finished download items
 *
 * Optional filters (CSV): outcome|outcomes=completed,warning,failed
 * and slot|slots|mediaKind|mediaKinds=stereo,spatial,video.
 * Empty / omitted = all. OR within a dimension; AND across dimensions.
 */
router.get('/history', async (req: Request, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(200, parseInt(String(req.query.limit || '50'), 10) || 50));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
    const filtersResult = parseQueueHistoryFilters(req.query as Record<string, unknown>);
    if ('error' in filtersResult) {
      return res.status(400).json(filtersResult.error);
    }

    res.json(await DownloadQueueQueryService.getQueueHistoryAsync({
      limit,
      offset,
      outcomes: filtersResult.value.outcomes,
      mediaKinds: filtersResult.value.mediaKinds,
    }));
  } catch (error: any) {
    console.error('[QUEUE-API] Error getting queue history:', error);
    res.status(500).json({ error: 'Failed to get queue history', message: error.message });
  }
});

/**
 * POST /api/v1/queue/reorder
 * Reorder pending download items in the queue
 */
router.post('/reorder', async (req: Request, res: Response) => {
  try {
    // `jobIds` is the frontend/public contract. Keep accepting the older
    // `commandIds` spelling for API clients created before queue grouping.
    const rawJobIds: unknown[] = Array.isArray(req.body?.jobIds)
      ? req.body.jobIds
      : Array.isArray(req.body?.commandIds)
        ? req.body.commandIds
        : [];
    const parsedJobIds = rawJobIds.map((value: unknown) => parseInt(String(value), 10));

    if (parsedJobIds.some((value) => !Number.isInteger(value) || value <= 0)) {
      return res.status(400).json({
        error: 'Invalid reorder set',
        message: 'jobIds must contain only positive integer ids',
      });
    }

    const distinctJobIds = Array.from(new Set(parsedJobIds));
    if (distinctJobIds.length !== parsedJobIds.length) {
      return res.status(400).json({
        error: 'Invalid reorder set',
        message: 'jobIds must not contain duplicate ids',
      });
    }

    const commandIds = distinctJobIds;
    const beforeJobId = req.body?.beforeJobId == null ? undefined : parseInt(String(req.body.beforeJobId), 10);
    const afterJobId = req.body?.afterJobId == null ? undefined : parseInt(String(req.body.afterJobId), 10);
    const position = req.body?.position === 'top' || req.body?.position === 'bottom'
      ? req.body.position as 'top' | 'bottom'
      : undefined;

    if (commandIds.length === 0) {
      return res.status(400).json({ error: 'Missing queue items', message: 'jobIds must contain one or more pending queue item ids' });
    }

    if (beforeJobId != null && (!Number.isInteger(beforeJobId) || beforeJobId <= 0)) {
      return res.status(400).json({
        error: 'Invalid reorder request',
        message: 'beforeJobId must be a positive integer when provided',
      });
    }

    if (afterJobId != null && (!Number.isInteger(afterJobId) || afterJobId <= 0)) {
      return res.status(400).json({
        error: 'Invalid reorder request',
        message: 'afterJobId must be a positive integer when provided',
      });
    }

    if (req.body?.position != null && position == null) {
      return res.status(400).json({
        error: 'Invalid reorder request',
        message: 'position must be top or bottom when provided',
      });
    }

    const targetCount = Number(beforeJobId != null) + Number(afterJobId != null) + Number(position != null);
    if (targetCount !== 1) {
      return res.status(400).json({
        error: 'Invalid reorder request',
        message: 'Provide exactly one of beforeJobId, afterJobId, or position',
      });
    }

    const changed = await runQueueUserWrite(() => DownloadWaitQueue.reorder(commandIds, {
      beforeJobId,
      afterJobId,
      position,
    }));

    res.json({ message: 'Queue reordered', changed });
  } catch (error: any) {
    console.error('[QUEUE-API] Error reordering queue:', error);
    res.status(isSqliteBusyError(error) ? 503 : 409).json({ error: 'Failed to reorder queue', message: error.message });
  }
});

/**
 * POST /api/v1/queue/clear-completed
 * Clear all completed download queue items
 */
/**
 * POST /api/v1/queue/prune
 * Remove every waiting (unclaimed) queue row in one write. Running or claimed
 * downloads are never touched. Body: { mediaKind?: "album"|"track"|"video", dryRun?: boolean }
 */
router.post('/prune', async (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
    const mediaKind = body.mediaKind == null ? null : String(body.mediaKind);
    if (mediaKind != null && !['album', 'track', 'video'].includes(mediaKind)) {
      return res.status(400).json({ error: 'Invalid prune request', message: 'mediaKind must be album, track or video' });
    }
    const dryRun = body.dryRun === true;
    const removed = await runQueueUserWrite(() => DownloadWaitQueue.pruneUnclaimed({
      mediaKind: mediaKind as 'album' | 'track' | 'video' | null,
      dryRun,
    }));
    if (!dryRun) DownloadQueueQueryService.invalidateSnapshots();
    res.json({ dryRun, removed });
  } catch (error: any) {
    console.error('[QUEUE-API] Error pruning queue:', error);
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to prune queue', message: error.message });
  }
});

/**
 * POST /api/v1/queue/dedupe
 * Drop waiting whole-album rows that repeat another row for the same release
 * group and slot. Body: { dryRun?: boolean }
 */
router.post('/dedupe', async (req, res) => {
  try {
    const dryRun = req.body?.dryRun === true;
    const removed = await runQueueUserWrite(() => DownloadWaitQueue.dedupeUnclaimedAlbums({ dryRun }));
    if (!dryRun) DownloadQueueQueryService.invalidateSnapshots();
    res.json({ dryRun, removed });
  } catch (error: any) {
    console.error('[QUEUE-API] Error deduping queue:', error);
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to dedupe queue', message: error.message });
  }
});

router.post('/clear-completed', async (req: Request, res: Response) => {
  try {
    const body = getObjectBody(req.body ?? {});
    rejectUnknownKeys(body, ['beforeCommandId']);
    const beforeCommandId = getOptionalInteger(body, 'beforeCommandId');
    if (beforeCommandId !== undefined && beforeCommandId < 1) return res.status(400).json({ error: 'Invalid history cutoff' });
    await runQueueUserWrite(() => CommandQueueManager.clearFinishedByTypes([
      CommandNames.DownloadAlbum,
      CommandNames.DownloadTrack,
      CommandNames.DownloadVideo,
      CommandNames.ImportDownload,
    ], beforeCommandId));
    res.json({ message: 'Finished download jobs cleared' });
  } catch (error: any) {
    if (isRequestValidationError(error)) return res.status(400).json({ error: error.message });
    console.error('[QUEUE-API] Error clearing completed:', error);
    res.status(500).json({ error: 'Failed to clear completed', message: error.message });
  }
});

/**
 * POST /api/v1/queue/pause
 * Pause download queue execution
 */
router.post('/pause', async (_req: Request, res: Response) => {
  try {
    if (process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') {
      return res.status(409).json({ error: 'Downloads are disabled on this server (DISCOGENIUS_DISABLE_DOWNLOADS=1)' });
    }
    await downloadProcessor.pause();
    res.sendStatus(204);
  } catch (error: any) {
    console.error('[QUEUE-API] Error pausing queue:', error);
    res.status(500).json({ error: 'Failed to pause queue', message: error.message });
  }
});

/**
 * POST /api/v1/queue/resume
 * Resume download queue execution
 */
router.post('/resume', async (_req: Request, res: Response) => {
  try {
    if (process.env.DISCOGENIUS_DISABLE_DOWNLOADS === '1') {
      return res.status(409).json({ error: 'Downloads are disabled on this server (DISCOGENIUS_DISABLE_DOWNLOADS=1)' });
    }
    await downloadProcessor.resume();
    res.sendStatus(204);
  } catch (error: any) {
    console.error('[QUEUE-API] Error resuming queue:', error);
    res.status(500).json({ error: 'Failed to resume queue', message: error.message });
  }
});

/**
 * GET /api/v1/queue/progress-stream
 * SSE endpoint for real-time progress updates
 */
router.get('/progress-stream', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Events wait for the initial snapshot, which is older and would undo them.
  let waiting: Array<[string, any]> | null = [];
  const sendEvent = (event: string, data: any) => {
    if (waiting) {
      waiting.push([event, data]);
      return;
    }
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  void Promise.allSettled([DownloadQueueQueryService.getQueueStatus(), runRead('activeProgress')])
    .then(([status, progress]) => {
      const live = waiting ?? [];
      waiting = null;
      if (res.destroyed) return;
      for (const read of [status, progress]) {
        if (read.status === 'rejected') console.error('[QUEUE-API] Error reading the initial progress:', read.reason);
      }
      if (status.status === 'fulfilled') sendEvent('status', status.value);
      if (progress.status === 'fulfilled' && progress.value.length > 0) sendEvent('progress-batch', progress.value);
      for (const [event, data] of live) sendEvent(event, data);
    });

  const onProgressBatch = (data: any) => sendEvent('progress-batch', data);
  const onStarted = (data: any) => sendEvent('started', data);
  const onCompleted = (data: any) => sendEvent('completed', data);
  const onFailed = (data: any) => sendEvent('failed', data);
  const onQueueStatus = (data: any) => sendEvent('queue-status', data);

  downloadEvents.on('progress-batch', onProgressBatch);
  downloadEvents.on('started', onStarted);
  downloadEvents.on('completed', onCompleted);
  downloadEvents.on('failed', onFailed);
  downloadEvents.on('queue-status', onQueueStatus);

  const heartbeat = setInterval(() => {
    sendEvent('heartbeat', { timestamp: Date.now() });
  }, 30000);

  req.on('close', () => {
    clearInterval(heartbeat);
    downloadEvents.off('progress-batch', onProgressBatch);
    downloadEvents.off('started', onStarted);
    downloadEvents.off('completed', onCompleted);
    downloadEvents.off('failed', onFailed);
    downloadEvents.off('queue-status', onQueueStatus);
  });
});

// --- TASK QUEUE ENDPOINTS (NON-DOWNLOAD COMMANDS) ---
const allowedJobTypes = new Set<string>(NON_DOWNLOAD_COMMAND_NAMES);
const defaultTaskStatuses: readonly CommandStatus[] = ['queued', 'started', 'completed', 'failed', 'cancelled'];
const taskCategories: readonly CommandQueueCategory[] = ['scans', 'other'];

function normalizeTaskStatusFilterValue(status: string): string {
  return status === 'running' ? 'started' : status;
}

/**
 * GET /api/v1/queue/tasks
 * Get task queue items
 */
router.get('/tasks', (req: Request, res: Response) => {
  const { limit, offset } = parseListPagination(req.query as Record<string, unknown>);

  const filtersResult = parseActivityFilters({
    query: req.query as Record<string, unknown>,
    defaultStatuses: defaultTaskStatuses,
    defaultCategories: taskCategories,
    allowedStatuses: ACTIVITY_FILTERS.statuses,
    allowedCategories: taskCategories,
    unsupportedLabel: 'task',
    normalizeStatus: normalizeTaskStatusFilterValue,
    getSupportedTypes: (categories) => categories.flatMap((category) => getCommandTypesForQueueCategory(category)),
    isTypeAllowed: (type) => allowedJobTypes.has(type),
  });

  if ('error' in filtersResult) {
    return res.status(400).json(filtersResult.error);
  }

  const { statuses, categories, types } = filtersResult.value;

  const page = getActivityPage({
    limit,
    offset,
    statuses: statuses as Array<(typeof ACTIVITY_FILTERS.statuses)[number]>,
    categories,
    types,
  });

  return res.json({
    items: page.items,
    total: page.total,
    limit: page.limit,
    offset: page.offset,
    hasMore: page.hasMore,
  });
});

/**
 * POST /api/v1/queue/tasks/add (or POST /api/v1/queue/tasks)
 * Add non-download task to queue
 */
router.post(['/tasks/add', '/tasks'], async (req: Request, res: Response) => {
  try {
    const body = getObjectBody(req.body);
    const type = getRequiredIdentifier(body, 'type');
    if (!allowedJobTypes.has(type)) {
      return res.status(400).json({ error: 'Unsupported job type' });
    }

    const payload = getObjectBody(body.payload, 'payload must be a JSON object');
    const priority = getOptionalInteger(body, 'priority') ?? 0;
    const refId = getOptionalIdentifier(body, 'ref_id');

    const id = await runQueueUserWrite(() => CommandQueueManager.push(type as CommandName, payload as AnyCommandBody, refId, priority));
    res.json({ id, message: 'Task added' });
  } catch (error: any) {
    if (isRequestValidationError(error)) {
      return res.status(400).json({ error: error.message });
    }
    res.status(queueMutationHttpStatus(error)).json({ error: error.message });
  }
});

/**
 * POST /api/v1/queue/tasks/clear-completed
 * Clear completed non-download tasks
 */
router.post('/tasks/clear-completed', async (req: Request, res: Response) => {
  try {
    const body = getObjectBody(req.body ?? {});
    rejectUnknownKeys(body, ['beforeCommandId']);
    const beforeCommandId = getOptionalInteger(body, 'beforeCommandId');
    if (beforeCommandId !== undefined && beforeCommandId < 1) return res.status(400).json({ error: 'Invalid history cutoff' });
    await runQueueUserWrite(() => CommandQueueManager.clearFinishedByTypes([...NON_DOWNLOAD_COMMAND_NAMES], beforeCommandId));
    res.json({ message: 'Completed tasks cleared' });
  } catch (error: any) {
    if (isRequestValidationError(error)) return res.status(400).json({ error: error.message });
    res.status(500).json({ error: 'Failed to clear task history', message: error.message });
  }
});

/**
 * POST /api/v1/queue/tasks/:id/retry
 * Retry a failed non-download task
 */
router.post('/tasks/:id/retry', async (req: Request, res: Response) => {
  const { id } = req.params;
  const commandId = parseInt(String(id), 10);
  if (Number.isNaN(commandId)) {
    return res.status(400).json({ error: 'Invalid job ID' });
  }

  const job = CommandQueueManager.get(commandId);
  if (!job) {
    return res.status(404).json({ error: 'Task not found' });
  }
  if (!allowedJobTypes.has(job.name)) {
    return res.status(404).json({ error: 'Task not found' });
  }

  if (job.status === 'started') {
    return res.status(409).json({ error: 'Task is processing' });
  }

  try {
    const retried = await runQueueUserWrite(() => {
      if (CommandQueueManager.get(commandId)?.status === 'started') return false;
      CommandQueueManager.retry(commandId);
      return true;
    });
    if (!retried) return res.status(409).json({ error: 'Task is processing' });
    res.json({ message: 'Task retried' });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to retry task', message: error.message });
  }
});

/**
 * DELETE /api/v1/queue/tasks/:id
 * Cancel a specific non-download task
 */
router.delete('/tasks/:id', async (req: Request, res: Response) => {
  const { id } = req.params;
  const commandId = parseInt(String(id), 10);
  if (Number.isNaN(commandId)) {
    return res.status(400).json({ error: 'Invalid job ID' });
  }

  const job = CommandQueueManager.get(commandId);
  if (!job) {
    return res.status(404).json({ error: 'Task not found' });
  }
  if (!allowedJobTypes.has(job.name)) {
    return res.status(404).json({ error: 'Task not found' });
  }

  if (job.status === 'started') {
    return res.status(409).json({ error: 'Task is processing' });
  }

  try {
    await runQueueUserWrite(() => CommandQueueManager.cancel(commandId));
    res.json({ message: 'Task cancelled' });
  } catch (error: any) {
    res.status(queueMutationHttpStatus(error)).json({ error: 'Failed to cancel task', message: error.message });
  }
});

/**
 * POST /api/v1/queue/tasks/process-monitored
 * Process monitored items (curation workflow trigger)
 */
router.post('/tasks/process-monitored', async (req: Request, res: Response) => {
  try {
    const body = getObjectBody(req.body ?? {});
    const artistId = getOptionalIdentifier(body, 'artistId');
    const commandId = await withSqliteWriteGate(() =>
      queueDownloadMissingPass({
        trigger: CommandTrigger.Manual,
        artistIds: artistId ? [artistId] : undefined,
      }),
     "route:v1:queue");
    res.json({
      message: 'Queued a download-missing command.',
      commandId,
      queued: commandId !== -1,
    });
  } catch (error: any) {
    if (isRequestValidationError(error)) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

export default router;
