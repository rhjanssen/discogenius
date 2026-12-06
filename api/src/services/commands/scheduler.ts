import { CommandTrigger } from "./command-trigger.js";
import { rootScanScheduleAnchor } from "./root-scan-schedule.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { getConfigSection, updateConfig, type MonitoringConfig as ConfigMonitoringConfig } from "../config/config.js";
import { DownloadMissingService } from "../music/download-missing-service.js";
import { RefreshArtistService } from "../music/refresh-artist-service.js";
import {CommandNames} from "./command-names.js";
import {CommandQueueManager, type CommandModel} from "./command-queue-manager.js";
import { getManagedArtists, getManagedArtistsDueForRefresh } from "../music/managed-artists.js";
import { readIntEnv } from "../../utils/env.js";
import { getPendingAcquisitionPlanningRevision } from "../music/acquisition-planning-control.js";
import {
    getArtistsWithPendingJobs,
    getEffectiveMonitoringRuntimeState,
    hasActiveArtistWorkflowJobs,
    hasActiveHousekeepingTask,
    hasActiveMonitoringCycleWorkflow,
    hasActiveTask,
    hasActiveLibraryWideRescan,
    loadMonitoringProgress,
    saveMonitoringProgress,
    stampMonitoringCompleted,
} from "./task-state.js";
import {
    isScheduledTaskDue,
    normalizeArtistIds,
    normalizeMonitoringPassWorkflow,
    parseScheduledTaskTime,
    resolveMonitoringPassWorkflow,
    type MonitoringPassWorkflow,
} from "../config/schedule-policy.js";

export type { MonitoringConfig } from "./task-state.js";
export type { MonitoringPassWorkflow } from "../config/schedule-policy.js";

let schedulerInterval: NodeJS.Timeout | null = null;
let isMonitoring = false;
let isChecking = false;

let scheduledTaskUpsertStmt: any | null = null;
let scheduledTaskGetStmt: any | null = null;
let scheduledTaskQueueStampStmt: any | null = null;
let activeMonitoringDownloadPassStmt: any | null = null;
let latestMonitoringCycleStarterStmt: any | null = null;
let latestMonitoringTerminalPassStmt: any | null = null;

const SCHEDULED_TASK_TICK_MS = readIntEnv("DISCOGENIUS_TASK_SCHEDULER_TICK_MS", 30 * 1000, 1_000);
const HOUSEKEEPING_INTERVAL_MS = readIntEnv("DISCOGENIUS_HOUSEKEEPING_INTERVAL_MS", 24 * 60 * 60 * 1000, 60_000);
const MONITORING_DUE_CHECK_INTERVAL_MINUTES = readIntEnv("DISCOGENIUS_MONITORING_DUE_CHECK_INTERVAL_MINUTES", 24 * 60, 1);
const HEALTH_CHECK_INTERVAL_MINUTES = 360;
const DATABASE_BACKUP_INTERVAL_MINUTES = 10_080;
const COMPACT_DATABASE_INTERVAL_MINUTES = 10_080;
// Paced upgrade pass: small batches several times a day (see handleCheckUpgrades).
const CHECK_UPGRADES_INTERVAL_MINUTES = 180;
// Daily library passes; each finds only the files still left to do.
const AUDIO_FILE_MAINTENANCE_INTERVAL_MINUTES = 24 * 60;

export type ScheduledTaskKey =
    | "monitoring-cycle"
    | "root-scan"
    | "housekeeping"
    | "health-check"
    | "backup-database"
    | "compact-database"
    | "check-upgrades"
    | "convert-lossless"
    | "reconcile-lyrics"
    | "replaygain-backfill";

interface ScheduledTaskDefinition {
    key: ScheduledTaskKey;
    name: string;
    taskName:
        | typeof CommandNames.RefreshMetadata
        | typeof CommandNames.RescanFolders
        | typeof CommandNames.Housekeeping
        | typeof CommandNames.CheckHealth
        | typeof CommandNames.BackupDatabase
        | typeof CommandNames.CompactDatabase
        | typeof CommandNames.CheckUpgrades
        | typeof CommandNames.ConvertLossless
        | typeof CommandNames.ReconcileLyrics
        | typeof CommandNames.BackfillReplayGain;
    intervalMinutes: number;
    enabled: boolean;
}

interface ScheduledTaskRow {
    task_key: ScheduledTaskKey;
    name: string;
    interval_minutes: number;
    enabled: number;
    last_queued_at?: string | null;
}

export interface ScheduledTaskSnapshot {
    key: ScheduledTaskKey;
    name: string;
    taskName: string;
    intervalMinutes: number;
    enabled: boolean;
    lastQueuedAt: string | null;
    nextRunAt: string | null;
    active: boolean;
}

function getScheduledTaskUpsertStmt() {
    if (!scheduledTaskUpsertStmt) {
        scheduledTaskUpsertStmt = db.prepare(`
      INSERT INTO scheduled_tasks (task_key, name, interval_minutes, enabled, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(task_key) DO UPDATE SET
        name = excluded.name,
        interval_minutes = excluded.interval_minutes,
        enabled = excluded.enabled,
        updated_at = CURRENT_TIMESTAMP
    `);
    }
    return scheduledTaskUpsertStmt;
}

function getScheduledTaskGetStmt() {
    if (!scheduledTaskGetStmt) {
        scheduledTaskGetStmt = db.prepare(`
      SELECT task_key, name, interval_minutes, enabled, last_queued_at
      FROM scheduled_tasks
      WHERE task_key = ?
    `);
    }
    return scheduledTaskGetStmt;
}

function getScheduledTaskQueueStampStmt() {
    if (!scheduledTaskQueueStampStmt) {
        scheduledTaskQueueStampStmt = db.prepare(`
      UPDATE scheduled_tasks
      SET last_queued_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE task_key = ?
    `);
    }
    return scheduledTaskQueueStampStmt;
}

function getActiveMonitoringDownloadPassStmt() {
        if (!activeMonitoringDownloadPassStmt) {
                activeMonitoringDownloadPassStmt = db.prepare(`
            SELECT 1
            FROM commands
            WHERE name = ?
                AND json_extract(payload, '$.monitoringCycle') IS NOT NULL
                AND status IN ('queued', 'started')
            LIMIT 1
        `);
        }

        return activeMonitoringDownloadPassStmt;
}

interface PendingMonitoringTerminalPass {
    id: number;
    monitoring_cycle: MonitoringPassWorkflow;
    trigger: number;
}

function getLatestMonitoringCycleStarterStmt() {
    if (!latestMonitoringCycleStarterStmt) {
        latestMonitoringCycleStarterStmt = db.prepare(`
            SELECT
                id,
                json_extract(payload, '$.monitoringCycle') AS monitoring_cycle,
                trigger
            FROM commands
            WHERE name = ?
                AND status IN ('completed', 'failed')
                AND ref_id IN (?, ?, ?)
            ORDER BY id DESC
            LIMIT 1
        `);
    }

    return latestMonitoringCycleStarterStmt;
}

function getLatestMonitoringTerminalPassStmt() {
    if (!latestMonitoringTerminalPassStmt) {
        latestMonitoringTerminalPassStmt = db.prepare(`
            SELECT id
            FROM commands
            WHERE name = ?
                AND ref_id IN (?, ?, ?)
            ORDER BY id DESC
            LIMIT 1
        `);
    }

    return latestMonitoringTerminalPassStmt;
}

function getPendingMonitoringTerminalPass(): PendingMonitoringTerminalPass | null {
    const monitoringRefs = [
        "full-cycle",
        "curation-cycle",
        "root-scan-cycle",
    ] as const;
    const row = getLatestMonitoringCycleStarterStmt().get(
        CommandNames.RefreshMetadata,
        ...monitoringRefs.map((workflow) => `metadata-refresh:${workflow}`),
    ) as PendingMonitoringTerminalPass | undefined;
    if (!row || !resolveMonitoringPassWorkflow(row.monitoring_cycle)) {
        return null;
    }

    const latestTerminal = getLatestMonitoringTerminalPassStmt().get(
        CommandNames.DownloadMissing,
        ...monitoringRefs.map((workflow) => `download-missing:${workflow}`),
    ) as { id: number } | undefined;
    if (latestTerminal && latestTerminal.id > row.id) {
        return null;
    }

    return row;
}

function hasPendingMonitoringTerminalPass(): boolean {
    return getPendingMonitoringTerminalPass() !== null;
}

function getScheduledTaskInsertStmt() {
    return db.prepare(`
      INSERT OR IGNORE INTO scheduled_tasks (task_key, name, interval_minutes, enabled, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    `);
}

function getScheduledTaskUpdateStmt() {
    return db.prepare(`
      UPDATE scheduled_tasks
      SET name = ?,
          interval_minutes = ?,
          enabled = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE task_key = ?
    `);
}

export function getMonitoringStatus(): { running: boolean; checking: boolean; config: import("./task-state.js").MonitoringConfig } {
    const configFromFile = getConfigSection("monitoring");
    const runtimeState = getEffectiveMonitoringRuntimeState({ isChecking });
    const checking = runtimeState.checkInProgress;

    const config: import("./task-state.js").MonitoringConfig = {
        ...configFromFile,
        ...runtimeState,
    };

    return {
        running: isMonitoring,
        checking,
        config,
    };
}

export function updateMonitoringConfig(updates: Partial<ConfigMonitoringConfig>): import("./task-state.js").MonitoringConfig {
    updateConfig("monitoring", updates);
    const config = getMonitoringStatus().config;

    // The schedule row is the authority for its user-editable interval. Config
    // changes only own whether active monitoring is enabled; carrying the
    // environment default through this bridge used to silently erase a custom
    // interval whenever any monitoring setting changed.
    updateScheduledTask("monitoring-cycle", {
        enabled: config.enable_active_monitoring,
    });

    if (!isMonitoring) {
        startMonitoring();
    }

    return config;
}

function selectMetadataRefreshArtists(options: {
    artistIds?: string[];
    dueOnly?: boolean;
}) {
    const artistIds = normalizeArtistIds(options.artistIds);
    if (options.dueOnly) {
        const pendingArtistIds = getArtistsWithPendingJobs();
        return getManagedArtistsDueForRefresh({
            artistIds,
        }).filter((artist) => !pendingArtistIds.has(String(artist.id)));
    }

    return getManagedArtists({ orderByLastScanned: true, artistIds });
}

export function queueMetadataRefreshPass(options: {
    trigger?: number;
    monitoringCycle?: MonitoringPassWorkflow;
    dueOnly?: boolean;
    artistIds?: string[];
} = {}) {
    const monitoringCycle = normalizeMonitoringPassWorkflow(options.monitoringCycle);
    const artists = selectMetadataRefreshArtists({
        artistIds: options.artistIds,
        dueOnly: options.dueOnly,
    });
    // Scheduled RefreshArtist considers the complete managed artist set in one
    // daily pass. Discogenius fans that pass out into durable per-artist
    // commands, but keeps the same all-due semantics; queue equality and the
    // pending-id filter above prevent duplicate work.
    const queuedArtists = artists;
    const queuedArtistIds = queuedArtists.map((artist) => String(artist.id));
    const artistLabel = options.dueOnly ? "due managed artist(s)" : "managed artist(s)";
    const refId = monitoringCycle ? `metadata-refresh:${monitoringCycle}` : "metadata-refresh";
    const commandId = CommandQueueManager.push(
        CommandNames.RefreshMetadata,
        {
            title: "Refreshing metadata",
            description: queuedArtists.length > 0
                ? `Queueing metadata refresh for ${queuedArtists.length} ${artistLabel}`
                : (options.dueOnly ? "No managed artists are due for metadata refresh" : "Queueing metadata refresh"),
            artistIds: queuedArtistIds,
            expectedArtists: queuedArtists.length,
            monitoringCycle,
        },
        refId,
        0,
        options.trigger ?? CommandTrigger.Manual,
    );

    return commandId;
}

export function queueMonitoringCyclePass(options: { trigger?: number; includeRootScan?: boolean } = {}) {
    return queueMetadataRefreshPass({
        trigger: options.trigger,
        dueOnly: true,
        monitoringCycle: (options.includeRootScan ?? true) ? "full-cycle" : "curation-cycle",
    });
}

export function queueRescanFoldersPass(options: {
    trigger?: number;
    fullProcessing?: boolean;
    monitoringCycle?: Extract<MonitoringPassWorkflow, "full-cycle" | "root-scan-cycle">;
    artistIds?: string[];
    monitorArtist?: boolean;
    addNewArtists?: boolean;
    trackUnmappedFiles?: boolean;
    filter?: "none" | "known" | "matched";
} = {}) {
    const monitoringCycle = normalizeMonitoringPassWorkflow(options.monitoringCycle);
    const artistIds = normalizeArtistIds(options.artistIds) ?? [];
    const refId = artistIds.length > 0
        ? artistIds[0]
        : (monitoringCycle ? `rescan-folders:${monitoringCycle}` : "rescan-folders");
    const commandId = CommandQueueManager.push(
        CommandNames.RescanFolders,
        {
            addNewArtists: options.addNewArtists ?? false,
            artistIds,
            artistId: artistIds.length === 1 ? artistIds[0] : undefined,
            monitorArtist: options.monitorArtist ?? getConfigSection("monitoring").monitor_new_artists,
            fullProcessing: options.fullProcessing ?? false,
            trackUnmappedFiles: options.trackUnmappedFiles ?? true,
            filter: options.filter ?? (artistIds.length > 0 ? "matched" : "known"),
            monitoringCycle,
        },
        refId,
        0,
        options.trigger ?? CommandTrigger.Manual,
    );

    return commandId;
}

export function queueCurationPass(options: {
    trigger?: number;
    monitoringCycle?: MonitoringPassWorkflow;
    artistIds?: string[];
    providerPriorityRevision?: string;
} = {}) {
    const monitoringCycle = normalizeMonitoringPassWorkflow(options.monitoringCycle);
    const artistIds = normalizeArtistIds(options.artistIds);
    const artists = getManagedArtists({ orderByLastScanned: true, artistIds });
    const artistScope = artistIds && artistIds.length > 0
        ? `:artists:${[...artistIds].sort().join(",")}`
        : "";
    const refId = `${monitoringCycle ? `apply-curation:${monitoringCycle}` : "apply-curation"}${artistScope}`;
    const providerPriorityRevision = options.providerPriorityRevision
        ?? (artistIds == null ? getPendingAcquisitionPlanningRevision() ?? undefined : undefined);
    return CommandQueueManager.push(
        CommandNames.ApplyCuration,
        {
            title: "Applying curation",
            description: artists.length > 0
                ? `Queueing curation for ${artists.length} managed artist(s)`
                : "Queueing curation",
            artistIds,
            expectedArtists: artists.length,
            monitoringCycle,
            providerPriorityRevision,
        },
        refId,
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueDownloadMissingPass(options: {
    trigger?: number;
    priority?: number;
    monitoringCycle?: MonitoringPassWorkflow;
    artistIds?: string[];
    skipStalePlanningCheck?: boolean;
} = {}) {
    const monitoringCycle = normalizeMonitoringPassWorkflow(options.monitoringCycle);
    const artistIds = normalizeArtistIds(options.artistIds);
    const providerPriorityRevision = options.skipStalePlanningCheck
        ? null
        : getPendingAcquisitionPlanningRevision();
    if (providerPriorityRevision) {
        return queueCurationPass({
            trigger: options.trigger,
            monitoringCycle: monitoringCycle ?? "curation-cycle",
            artistIds,
            providerPriorityRevision,
        });
    }
    const artistScope = artistIds && artistIds.length > 0
        ? `:artists:${[...artistIds].sort().join(",")}`
        : "";
    const refId = monitoringCycle
        ? `download-missing:${monitoringCycle}${artistScope}`
        : `download-missing${artistScope}`;
    return CommandQueueManager.push(
        CommandNames.DownloadMissing,
        {
            artistIds,
            title: "Queueing missing downloads",
            description: "Adding monitored missing items to the download queue",
            monitoringCycle,
        },
        refId,
        options.priority ?? 0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

function hasActiveMonitoringCycleDownloadPass(): boolean {
    return Boolean(getActiveMonitoringDownloadPassStmt().get(CommandNames.DownloadMissing));
}

function markMonitoringCycleCompleted() {
    trySyncScheduledTasks();
    markScheduledTaskQueued("monitoring-cycle");
    stampMonitoringCompleted();
}

/**
 * Reconcile a monitoring cycle whose tagged work drained while an untagged
 * first-degree credited-artist hydration was still active.
 *
 * The completed RefreshMetadata orchestrator is the durable intent. A later
 * monitoring DownloadMissing row is the durable completion marker, so process
 * restart and repeated completion hooks are idempotent without an in-memory
 * flag, a wall-clock timeout, or a scan over the large command-history table.
 */
function reconcileMonitoringTerminalPass(): number {
    if (hasActiveMonitoringCycleWorkflow() || hasActiveArtistWorkflowJobs()) {
        return -1;
    }

    const pending = getPendingMonitoringTerminalPass();
    if (!pending || hasActiveMonitoringCycleDownloadPass()) {
        return -1;
    }

    return queueDownloadMissingPass({
        trigger: pending.trigger ?? CommandTrigger.Unspecified,
        monitoringCycle: pending.monitoring_cycle,
    });
}

export function queueNextMonitoringPass(job: Pick<CommandModel, "name" | "payload" | "trigger">) {
    const monitoringCycle = resolveMonitoringPassWorkflow(job.payload?.monitoringCycle);
    if (!monitoringCycle) {
        // Credited hydration deliberately has no monitoringCycle tag. Its final
        // completion is nevertheless the point at which a deferred global
        // DownloadMissing becomes eligible.
        reconcileMonitoringTerminalPass();
        return;
    }
    const expectedArtists = typeof job.payload?.expectedArtists === "number"
        ? job.payload.expectedArtists
        : undefined;

    switch (job.name) {
        case CommandNames.RefreshMetadata:
            // Even when 0 artists are due for a metadata refresh, the cycle must
            // still run its terminal DownloadMissing pass — monitored albums can
            // become downloadable (provider match, new release) without any
            // artist being due. Mirrors Lidarr always RescanArtists-ing after the
            // refresh loop. Fall through to the deferral/terminal logic below.
            // Per-artist matching and curation are event-driven. Root-folder
            // inventory is an independent daily RescanFolders task.
            break;
        case CommandNames.RescanFolders:
            break;
        case CommandNames.ApplyCuration:
            if (expectedArtists === 0) {
                markMonitoringCycleCompleted();
                return;
            }
            // Preserve the legacy curation-cycle handoff. The durable
            // RefreshMetadata reconciliation below owns the scheduled
            // monitored-Artist cycle.
            queueDownloadMissingPass({
                trigger: job.trigger ?? CommandTrigger.Unspecified,
                monitoringCycle,
                artistIds: Array.isArray(job.payload?.artistIds)
                    ? job.payload.artistIds.map((id) => String(id))
                    : undefined,
                skipStalePlanningCheck: true,
            });
            return;
        default:
            break;
    }

    // Defer the terminal download pass until both the cycle's own tagged jobs
    // AND any in-flight artist intake/refresh/curation work have drained. The
    // latter (untagged RefreshArtist/RescanFolders/CurateArtist) is what produces
    // the monitored slots DownloadMissing queues from; without this guard the
    // cycle's DownloadMissing could fire mid-intake and queue nothing.
    if (hasActiveMonitoringCycleWorkflow() || hasActiveArtistWorkflowJobs()) {
        return;
    }

    if (job.name === CommandNames.DownloadMissing) {
        markMonitoringCycleCompleted();
        return;
    }

    reconcileMonitoringTerminalPass();
}

export function queueCheckUpgradesPass(options: { trigger?: number; mode?: "manual" | "settings" | "scheduled"; provider?: string } = {}) {
    return CommandQueueManager.push(
        CommandNames.CheckUpgrades,
        {
            title: options.provider ? `Checking ${options.provider} upgrades` : "Checking upgrades",
            description: "Scanning the library for quality upgrades",
            mode: options.provider ? "manual" : options.mode ?? "manual",
            ...(options.provider ? { provider: options.provider } : {}),
        },
        options.provider ? `check-upgrades:${options.provider}` : "check-upgrades",
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueHousekeepingPass(options: { trigger?: number } = {}) {
    const trigger = options.trigger ?? CommandTrigger.Scheduled;
    const commandId = CommandQueueManager.push(
        CommandNames.Housekeeping,
        {
            title: "Running housekeeping",
            description: "Cleaning runtime state and stale library records",
        },
        "housekeeping",
        // Ahead of the RefreshArtist flood (priority 0/-1) so leftover-file
        // cleanup is not starved for hours behind metadata refresh.
        5,
        trigger,
    );
    if (commandId !== -1) {
        markScheduledTaskQueued("housekeeping");
    }
    return commandId;
}

function getScheduledTaskDefinitions(): ScheduledTaskDefinition[] {
    const { config } = getMonitoringStatus();

    return [
        {
            key: "monitoring-cycle",
            name: "Refresh Artists",
            taskName: CommandNames.RefreshMetadata,
            intervalMinutes: MONITORING_DUE_CHECK_INTERVAL_MINUTES,
            enabled: Boolean(config.enable_active_monitoring),
        },
        {
            key: "root-scan",
            name: "Rescan Folders",
            taskName: CommandNames.RescanFolders,
            intervalMinutes: 24 * 60,
            enabled: true,
        },
        {
            key: "housekeeping",
            name: "Housekeeping",
            taskName: CommandNames.Housekeeping,
            intervalMinutes: Math.max(1, Math.round(HOUSEKEEPING_INTERVAL_MS / 60_000)),
            enabled: true,
        },
        {
            key: "health-check",
            name: "Check Health",
            taskName: CommandNames.CheckHealth,
            intervalMinutes: HEALTH_CHECK_INTERVAL_MINUTES,
            enabled: true,
        },
        {
            key: "backup-database",
            name: "Backup Database",
            taskName: CommandNames.BackupDatabase,
            intervalMinutes: DATABASE_BACKUP_INTERVAL_MINUTES,
            enabled: true,
        },
        {
            key: "compact-database",
            name: "Compact Database",
            taskName: CommandNames.CompactDatabase,
            intervalMinutes: COMPACT_DATABASE_INTERVAL_MINUTES,
            enabled: true,
        },
        {
            key: "check-upgrades",
            name: "Check Upgrades",
            taskName: CommandNames.CheckUpgrades,
            intervalMinutes: CHECK_UPGRADES_INTERVAL_MINUTES,
            enabled: true,
        },
        {
            key: "convert-lossless",
            name: "Store Lossless as FLAC",
            taskName: CommandNames.ConvertLossless,
            intervalMinutes: AUDIO_FILE_MAINTENANCE_INTERVAL_MINUTES,
            enabled: true,
        },
        {
            key: "reconcile-lyrics",
            name: "Reconcile Lyrics",
            taskName: CommandNames.ReconcileLyrics,
            intervalMinutes: AUDIO_FILE_MAINTENANCE_INTERVAL_MINUTES,
            enabled: true,
        },
        {
            key: "replaygain-backfill",
            name: "Measure ReplayGain",
            taskName: CommandNames.BackfillReplayGain,
            intervalMinutes: AUDIO_FILE_MAINTENANCE_INTERVAL_MINUTES,
            enabled: true,
        },
    ];
}
function syncScheduledTasks() {
    const definitions = getScheduledTaskDefinitions();

    for (const definition of definitions) {
        getScheduledTaskInsertStmt().run(
            definition.key,
            definition.name,
            definition.intervalMinutes,
            definition.enabled ? 1 : 0,
        );
    }

    db.prepare(`
    DELETE FROM scheduled_tasks
    WHERE task_key NOT IN (${definitions.map(() => "?").join(", ")})
  `).run(...definitions.map((definition) => definition.key));

    db.prepare(`
      UPDATE scheduled_tasks
      SET last_queued_at = CURRENT_TIMESTAMP
      WHERE task_key = 'compact-database'
        AND last_queued_at IS NULL
    `).run();
}

function trySyncScheduledTasks(): boolean {
    try {
        const definitions = getScheduledTaskDefinitions();
        const row = db.prepare("SELECT count(*) as count FROM scheduled_tasks").get() as { count: number } | undefined;
        if (row && row.count >= definitions.length) {
            return true;
        }
        syncScheduledTasks();
        return true;
    } catch (error) {
        if (error && typeof error === "object" && (error as { code?: string }).code === "SQLITE_BUSY") {
            console.warn("[Monitoring] Scheduled task sync skipped because SQLite is busy; retrying on the next tick");
            return false;
        }
        throw error;
    }
}

function getScheduledTask(taskKey: ScheduledTaskKey): ScheduledTaskRow | null {
    return (getScheduledTaskGetStmt().get(taskKey) as ScheduledTaskRow | undefined) ?? null;
}

function markScheduledTaskQueued(taskKey: ScheduledTaskKey) {
    getScheduledTaskQueueStampStmt().run(taskKey);
}

function getScheduledTaskDefinitionByKey(taskKey: ScheduledTaskKey): ScheduledTaskDefinition | null {
    return getScheduledTaskDefinitions().find((definition) => definition.key === taskKey) ?? null;
}

function getEffectiveScheduledTaskDefinition(definition: ScheduledTaskDefinition) {
    const task = getScheduledTask(definition.key);
    return {
        ...definition,
        name: task?.name ?? definition.name,
        intervalMinutes: task?.interval_minutes ?? definition.intervalMinutes,
        enabled: task ? Boolean(task.enabled) : definition.enabled,
        lastQueuedAt: task?.last_queued_at ?? null,
        scheduleAnchor: definition.key === "root-scan"
            ? rootScanScheduleAnchor(task?.last_queued_at ?? null)
            : task?.last_queued_at ?? null,
    };
}

function getScheduledTaskActiveState(definition: ScheduledTaskDefinition): boolean {
    switch (definition.key) {
        case "monitoring-cycle":
            return hasActiveMonitoringCycleWorkflow() || hasPendingMonitoringTerminalPass();
        case "root-scan":
            return hasActiveLibraryWideRescan();
        case "housekeeping":
            return hasActiveHousekeepingTask();
        default:
            return hasActiveTask(definition.taskName);
    }
}

export function updateScheduledTask(taskKey: ScheduledTaskKey, updates: { enabled?: boolean; intervalMinutes?: number }) {
    syncScheduledTasks();

    const definition = getScheduledTaskDefinitionByKey(taskKey);
    if (!definition) {
        throw new Error(`Unknown scheduled task: ${taskKey}`);
    }

    const current = getScheduledTask(taskKey);
    const nextEnabled = updates.enabled ?? (current ? Boolean(current.enabled) : definition.enabled);
    const nextIntervalMinutes = updates.intervalMinutes ?? (current ? current.interval_minutes : definition.intervalMinutes);

    getScheduledTaskUpdateStmt().run(
        definition.name,
        nextIntervalMinutes,
        nextEnabled ? 1 : 0,
        taskKey,
    );

    const updated = getScheduledTask(taskKey);
    if (!updated) {
        throw new Error(`Failed to update scheduled task: ${taskKey}`);
    }

    const effective = getEffectiveScheduledTaskDefinition(definition);
    return {
        key: definition.key,
        name: definition.name,
        taskName: definition.taskName,
        intervalMinutes: updated.interval_minutes,
        enabled: Boolean(updated.enabled),
        lastQueuedAt: updated.last_queued_at ?? null,
        nextRunAt: effective.enabled
            ? new Date((parseScheduledTaskTime(effective.scheduleAnchor) ?? Date.now()) + updated.interval_minutes * 60_000).toISOString()
            : null,
        active: getScheduledTaskActiveState(definition),
    };
}

export function getScheduledTaskSnapshots(): ScheduledTaskSnapshot[] {
    // Read path (GET /system/task): sync opportunistically but never fail the
    // request over write-lock contention — the rows are already synced at boot
    // and on every scheduler tick, and the INSERT/DELETE here runs on the
    // fail-fast main thread, which used to 500 the task list exactly when the
    // user most wants to see what's running.
    trySyncScheduledTasks();

    return getScheduledTaskDefinitions().map((definition) => {
        const effective = getEffectiveScheduledTaskDefinition(definition);
        const task = getScheduledTask(definition.key);
        const lastQueuedAt = effective.lastQueuedAt;
        const parsedLastQueued = parseScheduledTaskTime(effective.scheduleAnchor);
        const nextDueAt = parsedLastQueued !== null
            ? parsedLastQueued + effective.intervalMinutes * 60_000
            : Date.now();

        const nextRunAt = effective.enabled ? new Date(nextDueAt).toISOString() : null;

        return {
            key: definition.key,
            name: definition.name,
            taskName: definition.taskName,
            intervalMinutes: effective.intervalMinutes,
            enabled: effective.enabled,
            lastQueuedAt,
            nextRunAt,
            active: getScheduledTaskActiveState(definition),
        };
    });
}

export function pollScheduledTasks() {
    if (!trySyncScheduledTasks()) {
        return;
    }

    // This also repairs the restart window where all artist work had already
    // drained before the process came back and therefore no completion hook
    // remained to reconsider the terminal pass.
    reconcileMonitoringTerminalPass();

    for (const definition of getScheduledTaskDefinitions()) {
        const effective = getEffectiveScheduledTaskDefinition(definition);

        if (!effective.enabled) {
            continue;
        }

        if (!isScheduledTaskDue(effective.intervalMinutes, effective.scheduleAnchor)) {
            continue;
        }

        if (definition.key === "monitoring-cycle") {
            if (isChecking || hasActiveMonitoringCycleWorkflow() || hasPendingMonitoringTerminalPass() || hasActiveLibraryWideRescan()) {
                continue;
            }

            isChecking = true;
            saveMonitoringProgress(0, true);
            try {
                const commandId = queueMonitoringCyclePass({ trigger: CommandTrigger.Scheduled, includeRootScan: true });
                if (commandId !== -1) {
                    // Stamp at queue time so a cycle that fails to fully complete still
                    // won't re-queue every tick. markMonitoringCycleCompleted()
                    // refreshes it again when the full chain drains.
                    markScheduledTaskQueued("monitoring-cycle");
                    console.log("🔄 Scheduled monitoring cycle queued");
                }
            } finally {
                isChecking = false;
                saveMonitoringProgress(0, false);
            }

            continue;
        }

        if (definition.key === "housekeeping") {
            if (hasActiveHousekeepingTask()) {
                continue;
            }

            const commandId = queueHousekeepingPass({ trigger: CommandTrigger.Scheduled });
            if (commandId !== -1) {
                markScheduledTaskQueued(definition.key);
                console.log("🧹 Scheduled housekeeping queued");
            }
            continue;
        }

        if (definition.key === "root-scan") {
            if (hasActiveTask(CommandNames.RescanFolders) || hasActiveMonitoringCycleWorkflow()) {
                continue;
            }
            const commandId = queueRescanFoldersPass({
                trigger: CommandTrigger.Scheduled,
                fullProcessing: false,
                addNewArtists: false,
                filter: "known",
            });
            if (commandId !== -1) {
                markScheduledTaskQueued(definition.key);
                console.log("📁 Scheduled root-folder rescan queued");
            }
            continue;
        }

        if (definition.key === "check-upgrades") {
            if (hasActiveTask(definition.taskName)) {
                continue;
            }
            const commandId = queueCheckUpgradesPass({ trigger: CommandTrigger.Scheduled, mode: "scheduled" });
            if (commandId !== -1) {
                markScheduledTaskQueued(definition.key);
                console.log("⬆️ Scheduled upgrade check queued");
            }
            continue;
        }

        if (definition.key === "convert-lossless" || definition.key === "replaygain-backfill"
            || definition.key === "reconcile-lyrics") {
            if (hasActiveTask(definition.taskName)) {
                continue;
            }
            const commandId = definition.key === "convert-lossless"
                ? queueConvertLossless({ trigger: CommandTrigger.Scheduled })
                : definition.key === "reconcile-lyrics"
                    ? queueReconcileLyrics({ trigger: CommandTrigger.Scheduled })
                    : queueBackfillReplayGain({ trigger: CommandTrigger.Scheduled });
            if (commandId !== -1) {
                markScheduledTaskQueued(definition.key);
            }
            continue;
        }

        if (definition.key === "health-check" || definition.key === "backup-database" || definition.key === "compact-database") {
            if (hasActiveTask(definition.taskName)) {
                continue;
            }
            const commandId = definition.key === "health-check"
                ? queueCheckHealth({ trigger: CommandTrigger.Scheduled })
                : definition.key === "backup-database"
                    ? queueBackupDatabase({ trigger: CommandTrigger.Scheduled })
                    : queueCompactDatabase({ trigger: CommandTrigger.Scheduled });
            if (commandId !== -1) {
                markScheduledTaskQueued(definition.key);
                console.log(definition.key === "health-check"
                    ? "🩺 Scheduled health check queued"
                    : definition.key === "backup-database"
                        ? "💾 Scheduled database backup queued"
                        : "📦 Scheduled database compact queued");
            }
        }
    }
}
export function startMonitoring() {
    if (isMonitoring) {
        console.log("⚠️  Monitoring already running");
        return;
    }

    loadMonitoringProgress();
    trySyncScheduledTasks();

    const { config } = getMonitoringStatus();
    console.log(`🔍 Starting scheduled task runner (artist refresh and root scan every ${MONITORING_DUE_CHECK_INTERVAL_MINUTES}m, housekeeping every ${Math.round(HOUSEKEEPING_INTERVAL_MS / 3_600_000)}h)`);
    isMonitoring = true;

    let tickPending = false;
    const tick = () => {
        if (tickPending) return;
        tickPending = true;
        void withSqliteWriteGate(() => {
            if (isMonitoring) pollScheduledTasks();
        }, 'scheduler:tick').catch(error => {
            console.error("[Monitoring] Scheduler tick failed:", error);
        }).finally(() => { tickPending = false; });
    };

    tick();
    schedulerInterval = setInterval(tick, SCHEDULED_TASK_TICK_MS);
}

export function stopMonitoring() {
    if (!isMonitoring) {
        console.log("⚠️  Monitoring not running");
        return;
    }

    console.log("🛑 Stopping artist monitoring");
    isMonitoring = false;
    isChecking = false;

    if (schedulerInterval) {
        clearInterval(schedulerInterval);
        schedulerInterval = null;
    }
}

export async function checkNow(): Promise<{ newAlbums: number; artists: number }> {
    console.log("🔍 Manual metadata refresh triggered (TIDAL data only, no curation/downloads)");

    const artists = getManagedArtists({ orderByLastScanned: true }) as any[];

    if (artists.length === 0) {
        console.log("📭 No artists with monitored items");
        return { newAlbums: 0, artists: 0 };
    }

    const artistsWithPendingJobs = getArtistsWithPendingJobs();

    const totalNewAlbums = 0;
    const scanTargets = artists;

    for (const artist of scanTargets) {
        if (artistsWithPendingJobs.has(String(artist.id))) {
            console.log(`  Skipping ${artist.name} (pending scan/curation job)`);
            continue;
        }

        try {
            console.log(`  Checking ${artist.name}...`);
            const isMonitored = Boolean(artist.monitor);
            await RefreshArtistService.refreshArtist(artist.id, {
                monitorArtist: isMonitored,
                hydrateCatalog: true,
                hydrateAlbumTracks: false,
            });
        } catch (error) {
            console.error(`  ❌ Error checking ${artist.name}:`, error);
        }
    }

    console.log(`✅ Manual metadata refresh complete: scanned ${artists.length} artist(s)`);
    return { newAlbums: totalNewAlbums, artists: artists.length };
}

export async function queueCheckNow(): Promise<{ success: boolean; commandId?: number }> {
    const commandId = CommandQueueManager.push(
        "RefreshMetadata",
        {
            title: "Refreshing provider metadata",
            description: "Refreshing MusicBrainz metadata and provider availability",
        },
        "refresh_metadata_manual",
        1,
        1,
    );

    return { success: commandId > 0, commandId };
}

export async function downloadMissing(): Promise<{ albums: number; tracks: number; videos: number }> {
    console.log("📥 Queueing downloads for all monitored artists...");

    const monitoredArtists = getManagedArtists();

    if (monitoredArtists.length === 0) {
        console.log("📭 No monitored artists");
        return { albums: 0, tracks: 0, videos: 0 };
    }

    let totalAlbums = 0;
    let totalTracks = 0;
    let totalVideos = 0;

    for (const artist of monitoredArtists) {
        try {
            const queued = await DownloadMissingService.queueMonitoredItems(String(artist.id));
            totalAlbums += queued.albums;
            totalTracks += queued.tracks;
            totalVideos += queued.videos;

            const total = queued.albums + queued.tracks + queued.videos;
            if (total > 0) {
                console.log(`  📥 ${artist.name}: ${queued.albums} albums, ${queued.tracks} tracks, ${queued.videos} videos`);
            }
        } catch (error) {
            console.error(`  ❌ Error queueing downloads for ${artist.name}:`, error);
        }
    }

    console.log(`✅ Download queue complete: ${totalAlbums} albums, ${totalTracks} tracks, ${totalVideos} videos`);
    return { albums: totalAlbums, tracks: totalTracks, videos: totalVideos };
}
















// ============================================================================
// Phase 1: Manual Command Queue Functions
// ============================================================================

export function queueBulkRefreshArtist(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.BulkRefreshArtist,
        {},
        'bulk-refresh-artist',
        10,  // manual trigger boost
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueDownloadMissingForce(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.DownloadMissingForce,
        {},
        'download-missing-force',
        10,  // manual trigger boost
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueRescanAllRoots(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.RescanAllRoots,
        { addNewArtists: false },
        'rescan-all-roots',
        10,  // manual trigger boost
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueCheckHealth(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.CheckHealth,
        {},
        'check-health',
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueBackupDatabase(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.BackupDatabase,
        {},
        "backup-database",
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueCompactDatabase(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.CompactDatabase,
        {},
        'compact-database',
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueCleanupTempFiles(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.CleanupTempFiles,
        {},
        'cleanup-temp-files',
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

// Below the metadata-refresh flood (priority 0/-1): library-wide file passes
// yield to everything a user is waiting for.
export function queueConvertLossless(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.ConvertLossless,
        {},
        'convert-lossless',
        -5,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueReconcileLyrics(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.ReconcileLyrics,
        {},
        'reconcile-lyrics',
        -5,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueBackfillReplayGain(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.BackfillReplayGain,
        {},
        'replaygain-backfill',
        -10,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueCheckFlacCompression(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.CheckFlacCompression,
        {},
        'check-flac-compression',
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}

export function queueUpdateLibraryMetadata(options: { trigger?: number } = {}) {
    return CommandQueueManager.push(
        CommandNames.UpdateLibraryMetadata,
        {},
        'update-library-metadata',
        0,
        options.trigger ?? CommandTrigger.Manual,
    );
}
export function queueConfigPrune(options: {
    trigger?: number;
    priority?: number;
    refId?: string;
    refreshArtworkPreference?: boolean;
} = {}) {
    return CommandQueueManager.push(
        CommandNames.ConfigPrune,
        options.refreshArtworkPreference
            ? { refreshArtworkPreference: true }
            : {},
        options.refId ?? 'config-prune',
        options.priority ?? 0,
        options.trigger ?? CommandTrigger.Manual,
    );
}
