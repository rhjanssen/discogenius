/**
 * Command System - command/task management
 * 
 * This module provides a centralized command queue with:
 * - Type-based exclusivity (only one scan at a time, etc.)
 * - Disk access exclusivity (prevent concurrent disk operations)
 * - Priority ordering with manual trigger boost
 * - Deduplication of equivalent commands
 * 
 * Commands are categorized into:
 * - Download*  : Download operations (handled by DownloadProcessor)
 * - Scan*      : Metadata scanning (handled by Scheduler)
 * - Import*    : File import operations
 * - Library    : Library maintenance (rename, cleanup)
 * - System     : System tasks (backup, cleanup)
 */

import { db } from '../../database.js';
import { FileMutationJournal } from '../mediafiles/file-mutation-journal.js';
import { hasAgedImportHandoff } from './import-admission.js';
import { isBackgroundWorkPaused } from './runtime-control.js';
import { SQL_JSON_LIST, jsonList } from '../../utils/sql-id-list.js';
import {CommandModel} from "./command-model.js";
import {CommandNames, DOWNLOAD_COMMAND_NAMES, isCommandName} from "./command-names.js";
import {type CommandName} from "./command-queue-manager.js";
import {
    commandDiskScope,
    commandWritesLibraryFiles,
    getCommandDefinition,
    getCommandTypesForQueueCategory,
    type CommandDefinition,
    
} from './command-registry.js';
import type { CommandBodyCommon } from './command-bodies.js';

export interface CanStartCommandOptions {
    excludeCommandId?: number;
    /** Job types to ignore when evaluating running-job exclusivity (e.g. download types for the Scheduler). */
    excludeRunningTypes?: readonly string[];
}

const RUN_ALONE_PATIENCE_MINUTES = 10;
const RUN_ALONE_COMMAND_NAMES = Object.values(CommandNames).filter((name) => {
    const definition = getCommandDefinition(name);
    return definition.isExclusive || commandDiskScope(definition) === 'global';
});

const HEAVY_LIBRARY_FILE_PASSES: ReadonlySet<string> = new Set([
    CommandNames.ConvertLossless,
    CommandNames.ReconcileLyrics,
    CommandNames.BackfillReplayGain,
    CommandNames.CheckFlacCompression,
]);

function isHeavyLibraryFilePass(jobType: string, definition: CommandDefinition): boolean {
    return definition.stopsAtSafePoint === true && HEAVY_LIBRARY_FILE_PASSES.has(jobType);
}

// ============================================================================
// Command Manager Service
// ============================================================================

export class CommandManager {
    /**
     * Check if a command can be started based on exclusivity rules.
     * When payload is provided, dynamic exclusivity overrides are applied
     * (e.g. RescanFolders with addNewArtists becomes exclusive).
     */
    static canStartCommand(jobType: string, payload?: CommandBodyCommon, refId?: string | null, options?: CanStartCommandOptions): { canStart: boolean; reason?: string } {
        const definition = this.getDefinition(jobType);
        const diskScope = commandDiskScope(definition);
        const goesFirst = this.goesBefore(jobType);
        if (goesFirst) return { canStart: false, reason: `"${goesFirst}" has waited long and goes first` };
        // A pending journal is a half-finished rename. Folder-scoped retag and
        // import skip live-owned intents (another folder-scoped writer in flight)
        // and wait only for abandoned/global recovery; global commands wait on all.
        if (
            commandWritesLibraryFiles(definition)
            && FileMutationJournal.hasPending(diskScope === "folder" ? { ignoreLiveOwners: true } : undefined)
        ) {
            return { canStart: false, reason: 'Interrupted file changes are recovered first' };
        }
        // An aged import waits ahead of backup and other global maintenance.
        // It does not park a library retag: that work locks one album folder.
        if (diskScope === "global" && this.waitingToRunAlone()?.name !== jobType && hasAgedImportHandoff()) {
            return { canStart: false, reason: 'A completed download is imported first' };
        }

        // Dynamic exclusivity: RescanFolders with addNewArtists behaves as exclusive + type-exclusive
        const isLibraryWideScan = jobType === CommandNames.RescanFolders && (payload as any)?.addNewArtists === true;
        const effectiveIsExclusive = definition.isExclusive || isLibraryWideScan;
        const effectiveIsTypeExclusive = definition.isTypeExclusive || isLibraryWideScan;

        // Get currently processing jobs, excluding types from a different processor pipeline
        const excludeSet = options?.excludeRunningTypes && options.excludeRunningTypes.length > 0
            ? new Set(options.excludeRunningTypes)
            : null;
        const allProcessing = db.prepare(`
            SELECT id, name, progress_phase, ref_id, payload FROM commands WHERE status = 'started'
        `).all() as Array<{ id: number; name: string; progress_phase: string | null; ref_id: string | null; payload: string | null }>;
        const processingJobs = allProcessing
            .filter(job => job.id !== options?.excludeCommandId)
            .map(job => (DOWNLOAD_COMMAND_NAMES as readonly string[]).includes(job.name) && job.progress_phase === "importing"
                ? { ...job, name: CommandNames.ImportDownload } : job)
            // Downloads use a separate pipeline, but their import phase owns
            // library files and must obey the same disk exclusions as renames.
            .filter(job => !excludeSet?.has(job.name) || job.name === CommandNames.ImportDownload);

        if (processingJobs.length === 0) {
            return { canStart: true };
        }

        // Check for exclusive commands currently running
        for (const running of processingJobs) {
            const runningDef = this.getDefinition(running.name);
            let runningIsExclusive = runningDef.isExclusive;
            // Check if a running RescanFolders job is a library-wide scan
            if (running.name === CommandNames.RescanFolders && !runningIsExclusive) {
                try {
                    const runningPayload = JSON.parse(running.payload || '{}');
                    if (runningPayload.addNewArtists === true) {
                        runningIsExclusive = true;
                    }
                } catch { /* ignore parse errors */ }
            }
            if (runningIsExclusive) {
                return {
                    canStart: false,
                    reason: `"${runningDef.name}" is running`
                };
            }
        }

        // If this command is exclusive, check if anything is running
        if (effectiveIsExclusive && processingJobs.length > 0) {
            return {
                canStart: false,
                reason: `It runs alone, and ${processingJobs.length} other task${processingJobs.length === 1 ? " is" : "s are"} running`
            };
        }

        // Check type exclusivity
        if (effectiveIsTypeExclusive) {
            const sameTypeRunning = processingJobs.find(j => j.name === jobType);
            if (sameTypeRunning) {
                return {
                    canStart: false,
                    reason: `Another "${definition.name}" is running`
                };
            }
        }

        // Check per-ref exclusivity (e.g. only one RefreshArtist per artist at a time)
        if (definition.isPerRefExclusive && refId) {
            const sameRefRunning = processingJobs.find(j => j.name === jobType && j.ref_id === refId);
            if (sameRefRunning) {
                return {
                    canStart: false,
                    reason: `"${definition.name}" already runs for this item`,
                };
            }
        }

        // Optional command-level max concurrency cap
        const maxConcurrent = definition.resolveMaxConcurrent?.() ?? definition.maxConcurrent;
        if (maxConcurrent !== undefined) {
            const runningSameTypeCount = processingJobs.filter(j => j.name === jobType).length;
            if (runningSameTypeCount >= maxConcurrent) {
                return {
                    canStart: false,
                    reason: `${runningSameTypeCount} of these run at the same time at most`,
                };
            }
        }

        // Heavy library file passes (ConvertLossless, ReconcileLyrics,
        // BackfillReplayGain, CheckFlacCompression) share disk I/O and worker
        // slots without holding global exclusivity; run at most one at a time.
        if (isHeavyLibraryFilePass(jobType, definition)) {
            const runningPass = processingJobs.find(job => isHeavyLibraryFilePass(job.name, this.getDefinition(job.name)));
            if (runningPass) {
                const runningDef = this.getDefinition(runningPass.name);
                return {
                    canStart: false,
                    reason: `"${runningDef.name}" is running`,
                };
            }
        }

        // Global maintenance (backup, cleanup, move artist) still needs the
        // machine quiet. Folder-scoped commands only step aside for that
        // global work; they run beside each other and take per-album locks.
        if (diskScope === "global" || diskScope === "folder") {
            const blocking = processingJobs.find(job => {
                const scope = commandDiskScope(this.getDefinition(job.name));
                if (diskScope === "global") return scope !== "none";
                return scope === "global";
            });
            if (blocking) {
                const runningDef = this.getDefinition(blocking.name);
                return {
                    canStart: false,
                    reason: `"${runningDef.name}" is running`
                };
            }
        }

        return { canStart: true };
    }

    /**
     * The command that needs the disk or the machine for itself and has waited
     * longest. There is always another import, retag or refresh, so after a
     * while nothing new starts before it, as with Lidarr's exclusive commands.
     */
    private static waitingToRunAlone(): { name: CommandName; exclusive: boolean } | null {
        if (isBackgroundWorkPaused() || FileMutationJournal.hasPending({ ignoreLiveOwners: true })) return null;
        const row = db.prepare(`
            SELECT name FROM commands
            WHERE status = 'queued'
              AND (name IN ${SQL_JSON_LIST}
                OR (name = '${CommandNames.RescanFolders}' AND json_extract(payload, '$.addNewArtists') = 1))
              AND created_at <= datetime('now', ?)
              AND (retry_after IS NULL OR julianday(retry_after) <= julianday('now'))
            ORDER BY created_at, id LIMIT 1
        `).get(jsonList(RUN_ALONE_COMMAND_NAMES), `-${RUN_ALONE_PATIENCE_MINUTES} minutes`) as { name: CommandName } | undefined;
        return row
            ? { name: row.name, exclusive: row.name === CommandNames.RescanFolders || this.getDefinition(row.name).isExclusive }
            : null;
    }

    /** Name of the command that has waited long enough for this one to make way, running or not. */
    static goesBefore(jobType: string): string | null {
        if ((DOWNLOAD_COMMAND_NAMES as readonly string[]).includes(jobType)) return null;
        const waiting = this.waitingToRunAlone();
        if (!waiting || waiting.name === jobType) return null;
        return waiting.exclusive || commandWritesLibraryFiles(this.getDefinition(jobType)) ? this.getDefinition(waiting.name).name : null;
    }

    /** Name of a running command that changes library files. */
    static runningLibraryFileWriter(): string | null {
        const started = db.prepare("SELECT name, progress_phase FROM commands WHERE status = 'started'")
            .all() as Array<{ name: string; progress_phase: string | null }>;
        const writer = started.find((job) => {
            if ((DOWNLOAD_COMMAND_NAMES as readonly string[]).includes(job.name)) return job.progress_phase === "importing";
            return commandWritesLibraryFiles(this.getDefinition(job.name));
        });
        return writer ? this.getDefinition(writer.name).name : null;
    }

    /**
     * Get command definition by job type
     */
    static getDefinition(jobType: string): CommandDefinition {
        return getCommandDefinition(jobType);
    }

    /**
     * Get queue statistics grouped by category
     */
    static getTaskQueueStats(): {
        downloads: { queued: number; started: number; failed: number };
        scans: { queued: number; started: number; failed: number };
        other: { queued: number; started: number; failed: number };
    } {
        const downloadTypes = new Set(getCommandTypesForQueueCategory('downloads'));
        const scanTypes = new Set(getCommandTypesForQueueCategory('scans'));
        const stats = db.prepare(`
            SELECT
                name,
                status,
                COUNT(*) as count
            FROM commands
            WHERE status IN ('queued', 'started', 'failed')
            GROUP BY name, status
        `).all() as Array<{ name: string; status: string; count: number }>;

        const result = {
            downloads: { queued: 0, started: 0, failed: 0 },
            scans: { queued: 0, started: 0, failed: 0 },
            other: { queued: 0, started: 0, failed: 0 },
        };

        for (const stat of stats) {
            const category: keyof typeof result = downloadTypes.has(stat.name as CommandName)
                ? 'downloads'
                : scanTypes.has(stat.name as CommandName)
                    ? 'scans'
                    : 'other';
            const status = stat.status as 'queued' | 'started' | 'failed';
            if (result[category] && result[category][status] !== undefined) {
                result[category][status] = stat.count;
            }
        }

        return result;
    }

    /**
     * Get all currently running commands
     */
    static getRunningCommands(): Array<CommandModel & { definition: CommandDefinition }> {
        const jobs = db.prepare(`
            SELECT * FROM commands WHERE status = 'started'
        `).all() as any[];

        return jobs.flatMap((job) => {
            const jobType = String(job.name);
            if (!isCommandName(jobType)) {
                return [];
            }

            const hydrated = {
                ...job,
                type: jobType,
                payload: JSON.parse(job.payload || '{}'),
            } as CommandModel;

            return [{
                ...hydrated,
                definition: this.getDefinition(jobType),
            }];
        });
    }
}

export default CommandManager;

