import { registerSqliteWriteHoldBudget } from "../../database/sqlite-write-mutex.js";
import path from "node:path";
import { CommandTrigger } from "./command-trigger.js";
import { db, withSqliteWriteGate } from "../../database.js";
import {
    collectHealthDiagnosticsSnapshot,
    type HealthDiagnosticsSnapshot,
} from "./health.js";
import { libraryMetadataBackfillService, type MetadataFillOptions } from "../mediafiles/library-metadata-backfill.js";
import { OrganizerService } from "../mediafiles/organizer.js";
import { CommandModel, type CommandModelOf } from "./command-model.js";
import { CommandNames } from "./command-names.js";
import { getConfigSection } from "../config/config.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import { ArtistTopTrackService } from "../music/artist-top-track-service.js";

/** VACUUM rewrites the whole file, so a schedule only pays for it when a quarter of it is free. */
const COMPACT_FREE_PAGE_RATIO = 0.25;
const COMPACT_LEASE_MS = 4 * 60 * 60_000;
for (const step of ["compact:catalog", "compact:vacuum"]) {
    registerSqliteWriteHoldBudget(step, { maxHoldMs: COMPACT_LEASE_MS, reason: "Rewrites the whole database file; the task says that other changes wait" });
}

export interface SchedulerJobDescriptionUpdate {
    progress?: number;
    description?: string;
}

export interface SchedulerMaintenanceHandlerContext {
    updateCommandDescription: (options: SchedulerJobDescriptionUpdate) => void;
    yieldToEventLoop?: () => Promise<void>;
}

export interface ConfigPruneMaintenanceDependencies {
    pruneDisabledMetadata: () => Promise<void>;
    reconcileArtistMetadata?: (artistId: string, options: MetadataFillOptions) => Promise<{
        downloaded: number;
        failed: number;
        skipped: number;
    }>;
    reconcileLibraryMetadata: (options: MetadataFillOptions) => Promise<{
        downloaded: number;
        failed: number;
        skipped: number;
    }>;
}

const CONFIG_PRUNE_DEPENDENCIES: ConfigPruneMaintenanceDependencies = {
    pruneDisabledMetadata: () => OrganizerService.pruneDisabledMetadata(),
    reconcileLibraryMetadata: options => libraryMetadataBackfillService.fillMissingMetadataFilesForLibrary(options),
    reconcileArtistMetadata: (artistId, options) => libraryMetadataBackfillService.fillMissingMetadataFiles(artistId, options),
};

/** Reconcile actual library owners once. The backfill resolves selected
 * edition/artist artwork before replacing sidecars and embedded covers. */
export async function runConfigPruneMaintenance(
    job: CommandModelOf<typeof CommandNames.ConfigPrune>,
    context: SchedulerMaintenanceHandlerContext,
    dependencies: ConfigPruneMaintenanceDependencies = CONFIG_PRUNE_DEPENDENCIES,
): Promise<void> {
    if (job.payload.cleanupArtworkCache === true) {
        if (job.payload.refreshArtworkPreference === true) throw new Error("Complete library artwork replacement before starting cache cleanup");
        const { runArtworkCacheWork } = await import("./artwork-cache-work.js");
        return runArtworkCacheWork(job,context);
    }
    const refreshArtworkPreference = job.payload.refreshArtworkPreference === true;
    if (refreshArtworkPreference) {
        context.updateCommandDescription({ progress: 1, description: "Applying library artwork settings" });
    }
    const fillOptions: MetadataFillOptions = {
        repairMissingOnly: !refreshArtworkPreference,
        writeEmbeddedMediaMetadata: refreshArtworkPreference,
        fetchMissingLyrics: false,
        onProgress: refreshArtworkPreference ? description => context.updateCommandDescription({
            description: `Applying selected artwork - ${description}`,
        }) : undefined,
    };
    const scopedArtistIds = refreshArtworkPreference && Array.isArray(job.payload.artistIds)
        ? [...new Set(job.payload.artistIds.map((id) => String(id || "").trim()).filter(Boolean))]
        : [];
    let reconciliation: { downloaded: number; failed: number; skipped: number };
    if (scopedArtistIds.length > 0 && dependencies.reconcileArtistMetadata) {
        // Artwork re-resolution for named artists only (for example after an
        // artwork selection fix); the rest of the library is not revisited.
        reconciliation = { downloaded: 0, failed: 0, skipped: 0 };
        for (const [index, artistId] of scopedArtistIds.entries()) {
            context.updateCommandDescription({
                progress: Math.max(1, Math.floor((index / scopedArtistIds.length) * 100)),
                description: `Applying selected artwork - artist ${index + 1}/${scopedArtistIds.length}`,
            });
            const result = await dependencies.reconcileArtistMetadata(artistId, { ...fillOptions, onProgress: undefined });
            reconciliation.downloaded += result.downloaded;
            reconciliation.failed += result.failed;
            reconciliation.skipped += result.skipped;
            await context.yieldToEventLoop?.();
        }
    } else {
        await dependencies.pruneDisabledMetadata();
        reconciliation = await dependencies.reconcileLibraryMetadata(fillOptions);
    }
    if (refreshArtworkPreference && reconciliation.failed > 0) {
        throw new Error(`Artwork preference update incomplete: ${reconciliation.failed} library metadata operation(s) failed`);
    }
    if (refreshArtworkPreference) {
        context.updateCommandDescription({
            progress: 100,
            description: `Artwork preference applied; reconciled ${reconciliation.downloaded} library metadata file(s), 0 failed`,
        });
    }
}

export function formatHealthCheckDescription(snapshot: HealthDiagnosticsSnapshot): string {
    const totalIssues = snapshot.issues.length;
    if (totalIssues === 0) {
        return 'Healthy';
    }

    const errorCount = snapshot.issues.filter((issue) => issue.status === 'error').length;
    const warningCount = snapshot.issues.filter((issue) => issue.status === 'warning').length;

    if (errorCount > 0 && warningCount > 0) {
        return `${totalIssues} issue(s) detected (${errorCount} error(s), ${warningCount} warning(s))`;
    }

    if (errorCount > 0) {
        return `${totalIssues} issue(s) detected (${errorCount} error(s))`;
    }

    if (warningCount > 0) {
        return `${totalIssues} issue(s) detected (${warningCount} warning(s))`;
    }

    return `${totalIssues} issue(s) detected`;
}

export async function runLowCouplingMaintenanceJob(
    job: CommandModel,
    context: SchedulerMaintenanceHandlerContext,
) {
    switch (job.name) {
        case CommandNames.BulkRefreshArtist: {
            context.updateCommandDescription({
                progress: 10,
                description: 'Queueing metadata refresh for all monitored artists',
            });
            const { queueMetadataRefreshPass } = await import('./scheduler.js');
            queueMetadataRefreshPass({ trigger: job.trigger ?? CommandTrigger.Manual });
            context.updateCommandDescription({
                progress: 100,
                description: 'Queued metadata refresh for all monitored artists',
            });
            return;
        }
        case CommandNames.DownloadMissingForce: {
            CommandQueueManager.push(
                CommandNames.DownloadMissing,
                {},
                undefined,
                10,
            );
            context.updateCommandDescription({
                progress: 100,
                description: 'Queued force download of missing media',
            });
            return;
        }
        case CommandNames.RescanAllRoots: {
            context.updateCommandDescription({
                progress: 10,
                description: 'Queueing library-wide folder rescan',
            });
            const { queueRescanFoldersPass } = await import('./scheduler.js');
            queueRescanFoldersPass({ trigger: job.trigger ?? CommandTrigger.Manual, addNewArtists: true, filter: "none" });
            context.updateCommandDescription({
                progress: 100,
                description: 'Queued library-wide folder rescan',
            });
            return;
        }
        case CommandNames.CheckHealth: {
            const snapshot = collectHealthDiagnosticsSnapshot();
            context.updateCommandDescription({
                progress: 100,
                description: formatHealthCheckDescription(snapshot),
            });
            return;
        }
        case CommandNames.SendWeeklySummary: {
            const { sendPushMessage, weeklySummary } = await import('../notifications/push-messages.js');
            const { enabled } = getConfigSection("notifications");
            const summary = enabled ? weeklySummary() : null;
            if (summary) {
                await sendPushMessage(summary).catch((error: Error) => {
                    throw new Error(`The message was not sent: ${error.message}`);
                });
            }
            context.updateCommandDescription({ progress: 100, description: summary ? 'Weekly summary sent' : enabled ? 'Nothing to report this week' : 'Nothing sent: notifications are off' });
            return;
        }
        case CommandNames.CompactDatabase: {
            const pages = (pragma: string) => Number(db.pragma(pragma, { simple: true }));
            const sizeBefore = pages("page_count") * pages("page_size");
            // Each step below can be one native call of hours: no heartbeat can run until it returns.
            CommandQueueManager.renewLease(job.id, job.worker_id ?? "", COMPACT_LEASE_MS);
            context.updateCommandDescription({ progress: 10, description: 'Compacting. Other changes wait until this is done' });
            const { compactWithoutUnusedCatalog } = await import('../catalog/catalog-pruning-service.js');
            const albums = await compactWithoutUnusedCatalog();
            const vacuum = albums == null && (job.trigger === CommandTrigger.Manual
                || pages("freelist_count") > pages("page_count") * COMPACT_FREE_PAGE_RATIO);
            if (vacuum) await withSqliteWriteGate(() => { db.exec('VACUUM'); }, "compact:vacuum");
            const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
            context.updateCommandDescription({
                progress: 100,
                description: albums == null && !vacuum
                    ? 'Too little free space to compact'
                    : `Database compacted from ${gigabytes(sizeBefore)} to ${gigabytes(pages("page_count") * pages("page_size"))}`
                        + (albums ? `. Removed ${albums} albums of artists you do not follow` : ''),
            });
            return;
        }
        case CommandNames.BackupDatabase: {
            context.updateCommandDescription({ progress: 10, description: 'Creating and checking database backup' });
            const { backupDatabase } = await import('../database/database-backup.js');
            const { backupPath, prunedCount, integrity } = await backupDatabase();
            context.updateCommandDescription({
                progress: 100,
                description: `Created database backup ${path.basename(backupPath)}`
                    + (integrity.status === "healthy" ? '' : ' (the integrity check found errors)')
                    + (prunedCount > 0 ? ` (${prunedCount} old backup(s) pruned)` : ''),
            });
            return;
        }
        case CommandNames.CleanupTempFiles: {
            context.updateCommandDescription({ progress: 10, description: 'Cleaning temporary files' });
            const { pruneOrphanDownloadFolders, pruneStaleTempDirectories } = await import('./runtime-maintenance.js');
            const orphanFolders = pruneOrphanDownloadFolders();
            const tempDirs = pruneStaleTempDirectories();
            context.updateCommandDescription({
                progress: 100,
                description: orphanFolders > 0 || tempDirs > 0
                    ? `Cleaned ${orphanFolders} orphan download folder(s) and ${tempDirs} temp dir(s)`
                    : 'No temporary files to clean',
            });
            return;
        }
        case CommandNames.UpdateLibraryMetadata: {
            const summary = await ArtistTopTrackService.rebuildMissingMonitoredArtists((progress) => {
                const percent = progress.total > 0
                    ? Math.min(99, Math.max(2, Math.round((progress.index / progress.total) * 100)))
                    : 100;
                context.updateCommandDescription({
                    progress: percent,
                    description: `Indexing top tracks (${progress.index}/${progress.total}: ${progress.artistName})`,
                });
            });
            context.updateCommandDescription({
                progress: 100,
                description: summary.artists > 0
                    ? `Indexed ${summary.rows} top track(s) for ${summary.artists} monitored artist(s)`
                    : 'Library metadata index is current',
            });
            return;
        }
        case CommandNames.ConfigPrune: {
            return runConfigPruneMaintenance(job, context);
        }
        case CommandNames.ConvertLossless: {
            const { runConvertLossless } = await import("./audio-file-maintenance.js");
            return runConvertLossless(job, context);
        }
        case CommandNames.ReconcileLyrics: {
            const { runReconcileLyrics } = await import("./audio-file-maintenance.js");
            return runReconcileLyrics(job, context);
        }
        case CommandNames.BackfillReplayGain: {
            const { runBackfillReplayGain } = await import("./audio-file-maintenance.js");
            return runBackfillReplayGain(job, context);
        }
        case CommandNames.CheckFlacCompression: {
            const { runCheckFlacCompression } = await import("./audio-file-maintenance.js");
            return runCheckFlacCompression(job, context);
        }
        default:
            throw new Error(`Unsupported low-coupling maintenance job: ${job.name}`);
    }
}
