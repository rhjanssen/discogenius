import { MediaSeedService } from "../../music/media-seed-service.js";
import { lookUpTrackOffer, queueTrackDownload } from "../../music/track-download-service.js";
import { getManagedArtists } from "../../music/managed-artists.js";
import { db, withSqliteWriteGate } from "../../../database.js";
import {
    ARTIST_WORKFLOW_PRIORITY,
    queueArtistWorkflow,
} from "../../music/artist-workflow.js";
import { CommandTrigger } from "../command-trigger.js";
import { CommandQueueManager } from "../command-queue-manager.js";
import type { CommandHandler } from "./handler-context.js";
import { ArtistPipelineService } from "../../music/artist-pipeline-service.js";

export const handleRefreshArtist: CommandHandler<"RefreshArtist"> = async (job, ctx) => {
    const { phaseTimings } = await ArtistPipelineService.executePipeline({
        artistId: job.payload.artistId,
        artistName: job.payload.artistName,
        workflow: job.payload.workflow,
        monitorArtist: job.payload.monitorArtist,
        monitorAlbums: job.payload.monitorAlbums,
        hydrateCatalog: job.payload.hydrateCatalog,
        hydrateAlbumTracks: job.payload.hydrateAlbumTracks,
        forceUpdate: job.payload.forceUpdate,
        skipMetadataBackfill: false,
        monitoringCycle: job.payload.monitoringCycle,
        commandId: job.id,
        workerId: job.worker_id ?? undefined,
        trigger: job.trigger,
        priority: job.priority,
        isCancelled: () => Boolean(job.worker_id && !CommandQueueManager.isExecutionOwner(job.id, job.worker_id)),
        yieldToEventLoop: () => ctx.yieldToEventLoop(),
        onProgress: (progress, phaseDescription) => {
            ctx.updateCommandDescription(job, {
                progress,
                description: ctx.formatArtistPhaseDescription(job, phaseDescription),
            });
        },
    });
    await withSqliteWriteGate(() => CommandQueueManager.updateState(job.id, {
        workerId: job.worker_id ?? undefined,
        payloadPatch: { phaseTimings },
    }), "refresh:phase-timings");
};

export const handleRefreshMetadata: CommandHandler<"RefreshMetadata"> = async (job, ctx) => {
    const baseLabel = "Managed artists";
    ctx.updateCommandDescription(job, {
        progress: 5,
        description: `${baseLabel} - preparing metadata refresh`,
    });

    // Resolve target artists. Staleness selection already happened upstream in
    // queueMetadataRefreshPass (dueOnly for the monitoring cycle, all managed
    // artists for a manual refresh), and the resulting ids arrive as artistIds —
    // so this handler force-queues exactly what it was handed, no second filter.
    const selectedArtistIds = Array.isArray(job.payload.artistIds)
        ? job.payload.artistIds.map((id: any) => String(id))
        : undefined;
    const allArtists = getManagedArtists({ orderByLastScanned: true, artistIds: selectedArtistIds });

    let queued = 0;
    let skipped = 0;

    for (let i = 0; i < allArtists.length; i++) {
        if (job.worker_id && !CommandQueueManager.isExecutionOwner(job.id, job.worker_id)) {
            return;
        }
        const artist = allArtists[i];
        const artistId = String(artist.id);
        const artistName = String((artist as any).name || '').trim();

        const progress = Math.min(90, 10 + Math.round(((i + 1) / allArtists.length) * 80));
        ctx.updateCommandDescription(job, {
            progress,
            description: `${baseLabel} - queueing ${artistName || 'artist'} (${i + 1}/${allArtists.length}, ${queued} queued, ${skipped} skipped)`,
        });

        try {
            const monitoringCycle = job.payload.monitoringCycle;
            const commandId = queueArtistWorkflow({
                artistId,
                artistName,
                workflow: monitoringCycle ? "monitoring-intake" : "metadata-refresh",
                monitoringCycle,
                priority: ARTIST_WORKFLOW_PRIORITY.MONITORED_BATCH_BASE,
                trigger: job.trigger ?? CommandTrigger.Unspecified,
            });
            if (commandId !== -1) {
                queued++;
            } else {
                skipped++;
            }
        } catch (error: any) {
            console.error(`[CommandExecutor] RefreshMetadata: failed to queue ${artistName} (${artistId}):`, error?.message);
        }

        // Yield between artists so API requests/SSE aren't starved
        // during a long monitoring-cycle batch.
        await ctx.yieldToEventLoop();
    }

    ctx.updateCommandDescription(job, {
        progress: 100,
        description: `Queued ${queued} artist refresh job(s), skipped ${skipped} (${allArtists.length} total)`,
    });
};

export const handleFindTrack: CommandHandler<"FindTrack"> = async (job, ctx) => {
    const { download, ...track } = job.payload;
    const title = String(download.title || "this track");
    ctx.updateCommandDescription(job, { progress: 5, description: `Looking for ${title}` });
    const offer = await lookUpTrackOffer(track, (message) => {
        ctx.updateCommandDescription(job, { progress: 25, description: `Looking for ${title} - ${message}` });
    });
    if (!offer) throw new Error(`None of your streaming services has ${title}.`);
    await withSqliteWriteGate(() => queueTrackDownload(offer, download), "find-track:queue");
    ctx.updateCommandDescription(job, { progress: 100, description: `Found ${title}, download queued` });
};

export const handleSeedVideo: CommandHandler<"SeedVideo"> = async (job, ctx) => {
    const providerId = job.payload.providerId;
    ctx.updateCommandDescription(job, {
        progress: 5,
        description: `Adding video ${providerId}`,
    });

    await MediaSeedService.seedVideo(providerId, {
        monitorArtist: job.payload.monitorArtist ?? true,
        provider: job.payload.provider,
    });

    if (job.payload.monitorVideo !== false) {
        const providerItem = db.prepare(`
            SELECT MIN(video_match.recording_id) AS recordingId
            FROM ProviderItems item
            JOIN ProviderVideoMatches video_match
              ON video_match.provider_video_item_id = item.id
             AND video_match.match_state = 'accepted'
            WHERE item.entity_type = 'video'
              AND item.provider_id = ?
              AND (? IS NULL OR item.provider = ?)
            HAVING COUNT(DISTINCT video_match.recording_id) = 1
        `).get(
            providerId,
            job.payload.provider || null,
            job.payload.provider || null,
        ) as { recordingId?: number | null } | undefined;

        if (providerItem?.recordingId) {
            // Seeding a video selects it into every Video Library. A
            // selection the user already made by hand is left alone.
            db.prepare(`
                INSERT INTO LibraryVideos (
                                    library_id, video_recording_id, selection_mode,
                                    placement_mode, reason, selected_at, updated_at
                                )
                                SELECT library.id, ?, 'auto', 'separated',
                                       'seed_video', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                                FROM Libraries library
                                JOIN quality_profiles library_quality_profile
                                  ON library_quality_profile.id = library.quality_profile_id
                                WHERE library.enabled = 1
                                  AND EXISTS (
                                    SELECT 1
                                    FROM json_each(COALESCE(library_quality_profile.allowed_source_formats, '[]')) allowed_format
                                    WHERE allowed_format.value = 'video'
                                  )
                                ON CONFLICT(library_id, video_recording_id) DO NOTHING
            `).run(providerItem.recordingId);
        }
    }

    ctx.updateCommandDescription(job, {
        progress: 100,
        description: `Added video ${providerId}`,
    });
};
