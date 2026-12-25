import { MEDIA_SERVER_NAMES } from "../../../contracts/config.js";
import { compareWithServer, describeReport } from "../../media-servers/media-server-reconcile.js";
import { describePlaylistSyncReport, syncMediaServerPlaylists } from "../../media-servers/playlist-sync.js";
import { runRuntimeMaintenance } from "../runtime-maintenance.js";
import { runLowCouplingMaintenanceJob } from "../scheduler-maintenance-handlers.js";
import { queueUpdateLibraryMetadata } from "../scheduler.js";
import { CommandQueueManager } from "../command-queue-manager.js";
import { CommandTrigger } from "../command-trigger.js";
import { refreshListenerCounts } from "../../metadata/listener-count-service.js";
import { dropImitatingReleases } from "../../music/matcher-replay-service.js";
import { syncFollowedPlaylists } from "../../music/playlist-service.js";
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
    ctx.updateCommandDescription(job, {
        progress: 5,
        description: 'Running housekeeping',
    });
    await refreshListenerCounts();
    await dropImitatingReleases();
    await syncFollowedPlaylists();
    await syncMediaServerPlaylists();
    const isCancelled = () => CommandQueueManager.stopRequested(job.id);
    const summary = await runRuntimeMaintenance({
        isCancelled,
        onProgress: (progress, description) => {
            ctx.updateCommandDescription(job, { progress, description });
        },
        yieldToEventLoop: () => ctx.yieldToEventLoop(),
    });
    const catalogTotal =
        summary.catalogPlansPruned
        + summary.catalogAlbumsPruned
        + summary.catalogEditionsPruned
        + summary.catalogRecordingsPruned
        + summary.catalogArtistsPruned;
    const parts = [
        `Removed ${summary.duplicateLibraryFilesRemoved} duplicate media file row(s)`,
        `${summary.staleTrackedAssetsRemoved} stale tracked asset row(s)`,
        `pruned ${summary.historyJobsPruned} old job(s)`,
        `${summary.orphanDownloadFoldersRemoved} orphan download folder(s)`,
        `corrected ${summary.videoQualitiesCorrected} video quality tag(s)`,
        `removed ${summary.unmonitoredFilesRemoved} unmonitored file(s)`,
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

export const handleReconcileMediaServers: CommandHandler<"ReconcileMediaServers"> = async (job, ctx) => {
    const { server, fix } = job.payload;
    ctx.updateCommandDescription(job, { progress: 10, description: `Comparing the albums in ${MEDIA_SERVER_NAMES[server]}` });
    const report = await compareWithServer(server, fix);
    ctx.updateCommandDescription(job, { progress: 100, description: describeReport(report, fix) });
};

export const handleSyncMediaServerPlaylists: CommandHandler<"SyncMediaServerPlaylists"> = async (job, ctx) => {
    const { server } = job.payload;
    const label = server ? MEDIA_SERVER_NAMES[server] : "media servers";
    ctx.updateCommandDescription(job, { progress: 10, description: `Syncing playlists to ${label}` });
    const reports = await syncMediaServerPlaylists(server);
    ctx.updateCommandDescription(job, { progress: 100, description: describePlaylistSyncReport(reports) });
};
