import {
    MEDIA_SERVER_COMPARISON_REPORT_MAX_ITEMS,
    MEDIA_SERVER_NAMES,
    type MediaServerComparisonReportContract,
} from "../../../contracts/config.js";
import { compareWithServer, describeReport, type ServerMatchReport } from "../../media-servers/media-server-reconcile.js";
import { describePlaylistSyncReport, syncMediaServerPlaylists } from "../../media-servers/playlist-sync.js";
import { runRuntimeMaintenance } from "../runtime-maintenance.js";
import { runLowCouplingMaintenanceJob } from "../scheduler-maintenance-handlers.js";
import { queueUpdateLibraryMetadata } from "../scheduler.js";
import { CommandQueueManager } from "../command-queue-manager.js";
import { CommandTrigger } from "../command-trigger.js";
import { refreshListenerCounts } from "../../metadata/listener-count-service.js";
import { dropImitatingReleases } from "../../music/matcher-replay-service.js";
import { requestNewMusic, syncFollowedPlaylists } from "../../music/playlist-service.js";
import type {CommandModel} from "../command-model.js";
import type { CommandHandler } from "./handler-context.js";

/**
 * Shared handler for the low-coupling maintenance commands (CheckHealth,
 * CompactDatabase, BackupDatabase, ConfigPrune and so on). Each delegates to the
 * maintenance dispatcher, which fans out by command name internally.
 */
export const handleLowCouplingMaintenance: CommandHandler = async (job, ctx) => {
    const command = job as CommandModel;
    await runLowCouplingMaintenanceJob(command, {
        updateCommandDescription: (options) => ctx.updateCommandDescription(command, options),
        yieldToEventLoop: () => ctx.yieldToEventLoop(),
    });
};

export const handleHousekeeping: CommandHandler<"Housekeeping"> = async (job, ctx) => {
    const isCancelled = () => CommandQueueManager.stopRequested(job.id);
    const yieldFn = () => ctx.yieldToEventLoop();
    const checkCancelled = () => {
        if (isCancelled()) throw new Error("Housekeeping cancellation requested");
    };
    const phaseOptions = { isCancelled, yieldToEventLoop: yieldFn };

    checkCancelled();
    await yieldFn();
    ctx.updateCommandDescription(job, { progress: 2, description: "Refreshing listener counts" });
    await refreshListenerCounts(null, phaseOptions);

    checkCancelled();
    await yieldFn();
    ctx.updateCommandDescription(job, { progress: 4, description: "Dropping imitating releases" });
    await dropImitatingReleases(phaseOptions);

    checkCancelled();
    await yieldFn();
    ctx.updateCommandDescription(job, { progress: 6, description: "Syncing followed playlists" });
    await syncFollowedPlaylists(phaseOptions);

    checkCancelled();
    await yieldFn();
    ctx.updateCommandDescription(job, { progress: 8, description: "Syncing media server playlists" });
    await syncMediaServerPlaylists(undefined, phaseOptions);

    const summary = await runRuntimeMaintenance({
        isCancelled,
        onProgress: (progress, description) => {
            ctx.updateCommandDescription(job, { progress, description });
        },
        yieldToEventLoop: yieldFn,
    });
    const catalogTotal =
        summary.catalogPlansPruned
        + summary.catalogAlbumsPruned
        + summary.catalogEditionsPruned
        + summary.catalogRecordingsPruned
        + summary.catalogArtistsPruned;
    const parts = [
        `${summary.staleTrackedAssetsRemoved} stale tracked asset row(s)`,
        `pruned ${summary.historyJobsPruned} old job(s)`,
        `${summary.orphanDownloadFoldersRemoved} orphan download folder(s)`,
        `removed ${summary.unmonitoredFilesRemoved} unmonitored file(s)`,
        ...(summary.videoCoverFoldersRelocated > 0 ? [`relocated ${summary.videoCoverFoldersRelocated} video cover folder(s)`] : []),
        ...(catalogTotal > 0 ? [`pruned ${catalogTotal} unreferenced catalog row(s)`] : []),
    ];
    const prefix = summary.timedOut ? "Housekeeping stopped at time limit; " : "";
    ctx.updateCommandDescription(job, {
        progress: 100,
        description: prefix + parts.join(', '),
    });
    if (!summary.timedOut) {
        queueUpdateLibraryMetadata({ trigger: CommandTrigger.Scheduled });
    }
};

function capComparisonReport(report: ServerMatchReport): MediaServerComparisonReportContract {
    const maxItems = MEDIA_SERVER_COMPARISON_REPORT_MAX_ITEMS;
    return {
        albums: report.albums,
        split: report.split.slice(0, maxItems),
        splitTotal: report.split.length,
        misidentified: report.misidentified.slice(0, maxItems),
        misidentifiedTotal: report.misidentified.length,
        mixed: report.mixed.slice(0, maxItems),
        mixedTotal: report.mixed.length,
        fixed: report.fixed,
        errors: report.errors.slice(0, maxItems),
        errorsTotal: report.errors.length,
    };
}

export const handleReconcileMediaServers: CommandHandler<"ReconcileMediaServers"> = async (job, ctx) => {
    const { server, fix } = job.payload;
    const isCancelled = () => CommandQueueManager.stopRequested(job.id);
    const yieldToEventLoop = typeof ctx.yieldToEventLoop === "function"
        ? () => ctx.yieldToEventLoop()
        : async () => {};
    ctx.updateCommandDescription(job, { progress: 1, description: `Comparing the albums in ${MEDIA_SERVER_NAMES[server]}` });
    const report = await compareWithServer(server, fix, {
        isCancelled,
        onProgress: (progress, description) => ctx.updateCommandDescription(job, { progress, description }),
        yieldToEventLoop,
    });
    const repairableCount = report.split.length + report.misidentified.length;
    const comparisonReport = capComparisonReport(report);
    CommandQueueManager.updateState(job.id, {
        payloadPatch: { repairableCount, comparisonReport } as Partial<CommandModel["payload"]>,
        workerId: job.worker_id ?? undefined,
    });
    ctx.updateCommandDescription(job, { progress: 100, description: describeReport(report, fix) });
};

export const handleDownloadPlaylist: CommandHandler<"DownloadPlaylist"> = async (job, ctx) => {
    await requestNewMusic(job.payload.playlistId, {
        isCancelled: () => CommandQueueManager.stopRequested(job.id),
        onProgress: (progress, description) => ctx.updateCommandDescription(job, { progress, description }),
    });
};

export const handleSyncMediaServerPlaylists: CommandHandler<"SyncMediaServerPlaylists"> = async (job, ctx) => {
    const { server } = job.payload;
    const label = server ? MEDIA_SERVER_NAMES[server] : "media servers";
    const isCancelled = () => CommandQueueManager.stopRequested(job.id);
    const yieldToEventLoop = typeof ctx.yieldToEventLoop === "function"
        ? () => ctx.yieldToEventLoop()
        : async () => {};
    ctx.updateCommandDescription(job, { progress: 1, description: `Syncing playlists to ${label}` });
    const reports = await syncMediaServerPlaylists(server, {
        isCancelled,
        onProgress: (progress, description) => ctx.updateCommandDescription(job, { progress, description }),
        yieldToEventLoop,
    });
    ctx.updateCommandDescription(job, { progress: 100, description: describePlaylistSyncReport(reports) });
};
