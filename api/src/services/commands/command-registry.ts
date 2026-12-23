import { CommandTrigger } from "./command-trigger.js";
import type {
  SystemTaskCategoryContract,
  SystemTaskRiskContract,
} from "../../contracts/system-task.js";
import {CommandNames} from "./command-names.js";
import {type CommandName} from "./command-queue-manager.js";
import {
  queueCleanupTempFiles,
  queueCompactDatabase,
  queueSendWeeklySummary,
  queueConfigPrune,
  queueCurationPass,
  queueCheckHealth,
  queueBackupDatabase,
  queueBulkRefreshArtist,
  queueDownloadMissingForce,
  queueDownloadMissingPass,
  queueHousekeepingPass,
  queueMetadataRefreshPass,
  queueMonitoringCyclePass,
  queueRescanAllRoots,
  queueRescanFoldersPass,
  queueUpdateLibraryMetadata,
  queueCheckUpgradesPass,
  queueConvertLossless,
  queueReconcileLyrics,
  queueBackfillReplayGain,
  queueCheckFlacCompression,
} from "./scheduler.js";
import { getConfigSection } from "../config/config.js";
import { readIntEnv } from "../../utils/env.js";

/**
 * Local-MB Postgres is not public-API rate-limited, so two RefreshArtist
 * commands can fetch in parallel. SQLite writes still serialize via
 * short transactions. Servarr (and unknown/broken config) stay at 1.
 *
 * The local cap is runtime-configurable specifically so the release harness
 * can sweep 1/2/3/4/5/6/8 against the same build. The shipping default remains
 * the measured-conservative value of 2 until a real local-MB run justifies a
 * different choice; values above 8 are clamped to keep a typo from flooding
 * PostgreSQL or the SQLite writer.
 */
export function resolveRefreshArtistMaxConcurrent(): number {
  try {
    if (getConfigSection("catalog").source !== "musicbrainz") {
      return 1;
    }
    return Math.min(
      8,
      readIntEnv("DISCOGENIUS_LOCAL_MB_REFRESH_CONCURRENCY", 2, 1),
    );
  } catch {
    return 1;
  }
}

export interface CommandDefinition {
  type: CommandName;
  name: string;
  requiresDiskAccess: boolean;
  isTypeExclusive: boolean;
  isExclusive: boolean;
  isLongRunning: boolean;
  isPerRefExclusive?: boolean;
  /** Static concurrency cap. Prefer `resolveMaxConcurrent` when mode-dependent. */
  maxConcurrent?: number;
  /**
   * Optional dynamic concurrency (e.g. local-MB RefreshArtist). When present,
   * overrides `maxConcurrent` at scheduling time.
   */
  resolveMaxConcurrent?: () => number;
  /**
   * Durable per-file checkpoint. A process restart requeues the same command
   * and continues from settled rows. This is the type-level resume switch:
   * recovery reads it instead of a command-name list.
   * - `retag` stores the plan in CommandFileWork.
   * - `rename` stores the plan in CommandRenameWork.
   */
  fileWorkCheckpoint?: "retag" | "rename";
  /**
   * How this command shares the disk.
   * - `global`: one at a time against every other disk command (cleanup, move artist).
   * - `folder`: per-album locks plus the HDD I/O permit. Runs beside other folder-scoped commands.
   * - `none`: no disk admission.
   * Omitted means `global` when `requiresDiskAccess` is set, otherwise `none`.
   */
  diskScope?: "global" | "folder" | "none";
}

export type CommandDiskScope = "global" | "folder" | "none";

export function commandDiskScope(definition: Pick<CommandDefinition, "requiresDiskAccess" | "diskScope">): CommandDiskScope {
  if (definition.diskScope) return definition.diskScope;
  return definition.requiresDiskAccess ? "global" : "none";
}

/** True for both the global disk slot and per-album folder work. */
export function commandWritesLibraryFiles(definition: Pick<CommandDefinition, "requiresDiskAccess" | "diskScope">): boolean {
  return commandDiskScope(definition) !== "none";
}

export interface SystemTaskDefinition {
  id: string;
  kind: "scheduled" | "manual";
  commandName: string;
  name: string;
  description: string;
  taskName: CommandName;
  category: SystemTaskCategoryContract;
  riskLevel: SystemTaskRiskContract;
  visibleInSystemTasks: boolean;
  run: () => number;
}

export type CommandQueueCategory = "downloads" | "scans" | "other";

const COMMAND_QUEUE_CATEGORY_TYPES = {
  downloads: [
    CommandNames.DownloadTrack,
    CommandNames.DownloadVideo,
    CommandNames.DownloadAlbum,
    CommandNames.ImportDownload,
  ],
  scans: [
    CommandNames.RefreshArtist,
    CommandNames.RefreshAlbum,
    CommandNames.RefreshMetadata,
    CommandNames.ApplyCuration,
    CommandNames.ReplanAcquisition,
    CommandNames.DownloadMissing,
    CommandNames.CheckUpgrades,
    CommandNames.CurateArtist,
    CommandNames.RescanFolders,
    CommandNames.Housekeeping,
    CommandNames.ConfigPrune,
    CommandNames.MoveArtist,
    CommandNames.RenameFiles,
    CommandNames.RenameArtist,
    CommandNames.RetagFiles,
    CommandNames.RetagArtist,
    CommandNames.SeedVideo,
    CommandNames.FindTrack,
    CommandNames.ImportUnmappedFiles,
    CommandNames.LibraryBulkAction,
  ],
} satisfies Record<Exclude<CommandQueueCategory, "other">, readonly CommandName[]>;

export const PENDING_ACTIVITY_COMMAND_NAMES = COMMAND_QUEUE_CATEGORY_TYPES.scans;

export const COMMAND_DEFINITIONS = {
  [CommandNames.DownloadTrack]: {
    type: CommandNames.DownloadTrack,
    name: "Download track",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.BulkRefreshArtist]: {
    type: CommandNames.BulkRefreshArtist,
    name: "Refresh all artists",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.DownloadMissingForce]: {
    type: CommandNames.DownloadMissingForce,
    name: "Download missing (force)",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.RescanAllRoots]: {
    type: CommandNames.RescanAllRoots,
    name: "Rescan all folders",
    requiresDiskAccess: true,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.CheckHealth]: {
    type: CommandNames.CheckHealth,
    name: "Check health",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.CompactDatabase]: {
    type: CommandNames.CompactDatabase,
    name: "Compact database",
    requiresDiskAccess: true,
    isTypeExclusive: true,
    isExclusive: true,
    isLongRunning: true,
  },
  [CommandNames.SendWeeklySummary]: {
    type: CommandNames.SendWeeklySummary,
    name: "Send weekly summary",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.BackupDatabase]: {
    type: CommandNames.BackupDatabase,
    name: "Back up database",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.CleanupTempFiles]: {
    type: CommandNames.CleanupTempFiles,
    name: "Clean up temporary files",
    requiresDiskAccess: true,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.CleanupLibrary]: {
    type: CommandNames.CleanupLibrary,
    name: "Clean library",
    requiresDiskAccess: true,
    isTypeExclusive: true,
    isExclusive: true,
    isLongRunning: true,
  },
  [CommandNames.UpdateLibraryMetadata]: {
    type: CommandNames.UpdateLibraryMetadata,
    name: "Update library metadata",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ImportProviderArtists]: {
    type: CommandNames.ImportProviderArtists,
    name: "Import artists",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ImportUnmappedFiles]: {
    type: CommandNames.ImportUnmappedFiles,
    name: "Import unmapped files",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.LibraryBulkAction]: {
    type: CommandNames.LibraryBulkAction,
    name: "Library bulk action",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.SeedVideo]: {
    type: CommandNames.SeedVideo,
    name: "Add video",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
    isPerRefExclusive: true,
    maxConcurrent: 3,
  },
  [CommandNames.FindTrack]: {
    type: CommandNames.FindTrack,
    name: "Find track",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
    isPerRefExclusive: true,
    maxConcurrent: 1,
  },
  [CommandNames.DownloadVideo]: {
    type: CommandNames.DownloadVideo,
    name: "Download video",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.DownloadAlbum]: {
    type: CommandNames.DownloadAlbum,
    name: "Download album",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
  },
  // Catalog hydration is the write-heaviest work in the app. Intake fans out
  // one RefreshArtist command per artist. Servarr stays at 1 concurrent command
  // (public API + write cost). Local-MB may run 2: Postgres fetches overlap while
  // SQLite commits serialize via `withSqliteWriteGate` — do not raise further
  // without measuring busy-timeout / main-thread claim latency.
  [CommandNames.RefreshArtist]: {
    type: CommandNames.RefreshArtist,
    name: "Refresh artist",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
    isPerRefExclusive: true,
    maxConcurrent: 1,
    resolveMaxConcurrent: resolveRefreshArtistMaxConcurrent,
  },
  [CommandNames.MatchArtistProviders]: {
    type: CommandNames.MatchArtistProviders,
    name: "Find artist on services",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
    isPerRefExclusive: true,
    maxConcurrent: 1,
  },
  [CommandNames.RefreshAlbum]: {
    type: CommandNames.RefreshAlbum,
    name: "Refresh album",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.RefreshMetadata]: {
    type: CommandNames.RefreshMetadata,
    name: "Refresh metadata",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ApplyCuration]: {
    type: CommandNames.ApplyCuration,
    name: "Apply curation",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ReplanAcquisition]: {
    type: CommandNames.ReplanAcquisition,
    name: "Apply service order on next curation",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.DownloadMissing]: {
    type: CommandNames.DownloadMissing,
    name: "Download missing",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.CheckUpgrades]: {
    type: CommandNames.CheckUpgrades,
    name: "Check upgrades",
    // Reads TrackFiles (and probes a few bitrates) and queues downloads; it
    // never writes library files. As global disk work every aged import
    // handoff refused it (Lidarr's upgrade search needs no disk access either).
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.Housekeeping]: {
    type: CommandNames.Housekeeping,
    name: "Housekeeping",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ConvertLossless]: {
    type: CommandNames.ConvertLossless,
    name: "Store lossless as FLAC",
    // Disk work is per file: album folder lock and HDD permit only around
    // copy-in and copy-out. Holding a disk class would block global commands for days.
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ReconcileLyrics]: {
    type: CommandNames.ReconcileLyrics,
    name: "Reconcile lyrics",
    // Locks per album folder around the tag write only, like ConvertLossless.
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.BackfillReplayGain]: {
    type: CommandNames.BackfillReplayGain,
    name: "Measure ReplayGain",
    // Disk work is per file: album folder lock and HDD permit only around
    // copy-in and copy-out. Holding a disk class would block global commands for days.
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.CheckFlacCompression]: {
    type: CommandNames.CheckFlacCompression,
    name: "Check FLAC compression",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.ReconcileMediaServers]: {
    type: CommandNames.ReconcileMediaServers,
    name: "Compare with media server",
    requiresDiskAccess: false,
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
  },
  [CommandNames.CurateArtist]: {
    type: CommandNames.CurateArtist,
    name: "Curate artist",
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
    isPerRefExclusive: true,
    maxConcurrent: 3,
  },
  [CommandNames.ImportDownload]: {
    type: CommandNames.ImportDownload,
    name: "Import download",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
  },
  [CommandNames.EnrichImportedFiles]: {
    type: CommandNames.EnrichImportedFiles,
    name: "Enrich imported files",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
    maxConcurrent: 2,
  },
  [CommandNames.RescanFolders]: {
    type: CommandNames.RescanFolders,
    name: "Rescan folders",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: false,
    isExclusive: false,
    isPerRefExclusive: true,
    isLongRunning: true,
  },
  [CommandNames.ConfigPrune]: {
    type: CommandNames.ConfigPrune,
    name: "Apply metadata settings",
    requiresDiskAccess: true,
    isTypeExclusive: true,
    isExclusive: true,
    isLongRunning: true,
  },
  [CommandNames.MoveArtist]: {
    type: CommandNames.MoveArtist,
    name: "Move artist",
    requiresDiskAccess: true,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: true,
    isPerRefExclusive: true,
  },
  [CommandNames.RenameFiles]: {
    type: CommandNames.RenameFiles,
    name: "Rename files",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
    fileWorkCheckpoint: "rename",
  },
  [CommandNames.RenameArtist]: {
    type: CommandNames.RenameArtist,
    name: "Rename artist",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
    fileWorkCheckpoint: "rename",
  },
  [CommandNames.RetagFiles]: {
    type: CommandNames.RetagFiles,
    name: "Retag files",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
    fileWorkCheckpoint: "retag",
  },
  [CommandNames.RetagArtist]: {
    type: CommandNames.RetagArtist,
    name: "Retag artist",
    requiresDiskAccess: false,
    diskScope: "folder",
    isTypeExclusive: true,
    isExclusive: false,
    isLongRunning: true,
    fileWorkCheckpoint: "retag",
  },
} satisfies Record<string, CommandDefinition>;

const SYSTEM_TASK_DEFINITIONS: SystemTaskDefinition[] = ([
  {
    id: "monitoring-cycle",
    kind: "scheduled",
    commandName: "MonitoringCycle",
    name: "Refresh artists",
    description: "Refresh due monitored artists, what the services have, and curation state.",
    taskName: CommandNames.RefreshMetadata,
    category: "monitoring",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueMonitoringCyclePass({ trigger: CommandTrigger.Manual, includeRootScan: true }),
  },
  {
    id: "root-scan",
    kind: "scheduled",
    commandName: "RescanFolders",
    description: "Reconcile the configured library roots with tracked media files.",
    taskName: CommandNames.RescanFolders,
    category: "monitoring",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueRescanFoldersPass({ trigger: CommandTrigger.Manual, filter: "known" }),
  },
  {
    id: "housekeeping",
    kind: "scheduled",
    commandName: "Housekeeping",
    description: "Prune stale runtime files, command history, and temp directories.",
    taskName: CommandNames.Housekeeping,
    category: "maintenance",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueHousekeepingPass({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "health-check",
    kind: "scheduled",
    commandName: "CheckHealth",
    description: "Run health diagnostics across runtime paths, tools, and downloader capability checks.",
    taskName: CommandNames.CheckHealth,
    category: "maintenance",
    riskLevel: "low",
    visibleInSystemTasks: false,
    run: () => queueCheckHealth({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "backup-database",
    kind: "scheduled",
    commandName: "BackupDatabase",
    description: "Back up the database, check the copy for errors and remove the oldest backups.",
    taskName: CommandNames.BackupDatabase,
    category: "maintenance",
    riskLevel: "low",
    visibleInSystemTasks: false,
    run: () => queueBackupDatabase({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "refresh-metadata",
    kind: "manual",
    commandName: "RefreshMetadata",
    description: "Queue metadata refresh work for managed artists.",
    taskName: CommandNames.RefreshMetadata,
    category: "metadata",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueMetadataRefreshPass({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "apply-curation",
    kind: "manual",
    commandName: "ApplyCuration",
    description: "Queue a full curation pass for managed artists.",
    taskName: CommandNames.ApplyCuration,
    category: "library",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueCurationPass({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "download-missing",
    kind: "manual",
    commandName: "DownloadMissing",
    description: "Queue monitored missing items so download jobs can be processed by the queue.",
    taskName: CommandNames.DownloadMissing,
    category: "downloads",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueDownloadMissingPass({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "check-upgrades",
    kind: "scheduled",
    commandName: "CheckUpgrades",
    description: "Upgrade files below the audio/video quality setting using the quality the services really deliver. Scheduled runs queue a small batch at a time; Run now scans everything.",
    taskName: CommandNames.CheckUpgrades,
    category: "downloads",
    riskLevel: "medium",
    visibleInSystemTasks: true,
    run: () => queueCheckUpgradesPass({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "refresh-all-monitored",
    kind: "manual",
    commandName: "BulkRefreshArtist",
    description: "Queue a full refresh pass across all monitored artists.",
    taskName: CommandNames.BulkRefreshArtist,
    category: "metadata",
    riskLevel: "medium",
    visibleInSystemTasks: true,
    run: () => queueBulkRefreshArtist({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "download-missing-force",
    kind: "manual",
    commandName: "DownloadMissingForce",
    description: "Force a missing-download pass across monitored items.",
    taskName: CommandNames.DownloadMissingForce,
    category: "downloads",
    riskLevel: "medium",
    visibleInSystemTasks: true,
    run: () => queueDownloadMissingForce({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "rescan-all-roots",
    kind: "manual",
    commandName: "RescanAllRoots",
    description: "Scan all configured library roots for new artist folders and unmanaged changes.",
    taskName: CommandNames.RescanAllRoots,
    category: "library",
    riskLevel: "high",
    visibleInSystemTasks: true,
    run: () => queueRescanAllRoots({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "compact-database",
    kind: "scheduled",
    commandName: "CompactDatabase",
    description: "Rewrite the database without free space and without the catalog of artists you do not follow. Changes wait until it is done.",
    taskName: CommandNames.CompactDatabase,
    category: "maintenance",
    riskLevel: "high",
    visibleInSystemTasks: false,
    run: () => queueCompactDatabase({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "weekly-summary",
    kind: "scheduled",
    commandName: "SendWeeklySummary",
    description: "Send a message with what was added in the last seven days. Set up the messages under Settings > Notifications.",
    taskName: CommandNames.SendWeeklySummary,
    category: "maintenance",
    riskLevel: "low",
    visibleInSystemTasks: false,
    run: () => queueSendWeeklySummary({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "cleanup-temp-files",
    kind: "manual",
    commandName: "CleanupTempFiles",
    description: "Delete stale temp files left behind by downloads and processing.",
    taskName: CommandNames.CleanupTempFiles,
    category: "maintenance",
    riskLevel: "medium",
    visibleInSystemTasks: true,
    run: () => queueCleanupTempFiles({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "update-library-metadata",
    kind: "manual",
    commandName: "UpdateLibraryMetadata",
    description: "Queue metadata refresh work for the indexed local library surface.",
    taskName: CommandNames.UpdateLibraryMetadata,
    category: "metadata",
    riskLevel: "medium",
    visibleInSystemTasks: false,
    run: () => queueUpdateLibraryMetadata({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "convert-lossless",
    kind: "scheduled",
    commandName: "ConvertLossless",
    description: "Store stereo ALAC, WAV, AIFF, WavPack and APE library files as FLAC level 8 (verified bit for bit, tags carried), and recompress FLAC when that setting is on.",
    taskName: CommandNames.ConvertLossless,
    category: "library",
    riskLevel: "medium",
    visibleInSystemTasks: true,
    run: () => queueConvertLossless({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "reconcile-lyrics",
    kind: "scheduled",
    commandName: "ReconcileLyrics",
    description: "Make lyric sidecars match Save lyrics (written from the file's own lyrics tag or the service when on, removed when off) and embed lyrics when Embed lyrics is on.",
    taskName: CommandNames.ReconcileLyrics,
    category: "library",
    riskLevel: "low",
    visibleInSystemTasks: true,
    run: () => queueReconcileLyrics({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "replaygain-backfill",
    kind: "scheduled",
    commandName: "BackfillReplayGain",
    description: "Measure EBU R128 track and album ReplayGain for stereo albums that lack it and write only the ReplayGain tags. Low priority, idle disk I/O.",
    taskName: CommandNames.BackfillReplayGain,
    category: "metadata",
    riskLevel: "low",
    visibleInSystemTasks: true,
    run: () => queueBackfillReplayGain({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "check-flac-compression",
    kind: "manual",
    commandName: "CheckFlacCompression",
    description: "Re-encode a sample of library FLACs at level 8 in scratch and report the measured saving. Nothing in the library is written.",
    taskName: CommandNames.CheckFlacCompression,
    category: "maintenance",
    riskLevel: "low",
    visibleInSystemTasks: true,
    run: () => queueCheckFlacCompression({ trigger: CommandTrigger.Manual }),
  },
  {
    id: "config-prune",
    kind: "manual",
    commandName: "ConfigPrune",
    description: "Remove stale config-driven queue and metadata references.",
    taskName: CommandNames.ConfigPrune,
    category: "maintenance",
    riskLevel: "high",
    visibleInSystemTasks: true,
    run: () => queueConfigPrune({ trigger: CommandTrigger.Manual }),
  },
] satisfies Array<Omit<SystemTaskDefinition, "name"> & { name?: string }>)
  .map((task) => ({ name: COMMAND_DEFINITIONS[task.taskName].name, ...task }));

function normalizeCommandName(value: string): string {
  return String(value || "").trim().toLowerCase();
}

/** True when a process restart must continue this command from its file plan. */
export function commandResumesFromFileCheckpoint(jobType: string): boolean {
  return getCommandDefinition(jobType).fileWorkCheckpoint != null;
}

export function getCommandDefinition(jobType: string): CommandDefinition {
  const definition = COMMAND_DEFINITIONS[jobType as keyof typeof COMMAND_DEFINITIONS];
  if (definition) {
    return definition;
  }

  return {
    type: jobType as CommandName,
    name: jobType,
    requiresDiskAccess: false,
    isTypeExclusive: false,
    isExclusive: false,
    isLongRunning: false,
  };
}

/** What this command is called on screen; a few commands do different work depending on their payload. */
export function commandTitle(jobType: string, body?: object | null): string {
  const payload = body as Record<string, unknown> | null | undefined;
  if (jobType === CommandNames.ImportDownload && ["album", "track", "video"].includes(String(payload?.type))) {
    return `Import ${payload?.type}`;
  }
  if (jobType === CommandNames.RescanFolders && payload?.addNewArtists) return "Scan library";
  if (jobType === CommandNames.ConfigPrune) {
    if (payload?.cleanupArtworkCache === true) return "Clean artwork cache";
    if (payload?.refreshArtworkPreference === true) return "Update library artwork";
  }
  return getCommandDefinition(jobType).name;
}

export function getCommandDefinitions(): CommandDefinition[] {
  return Object.values(COMMAND_DEFINITIONS);
}

export function getCommandTypesForQueueCategory(category: CommandQueueCategory): CommandName[] {
  if (category === "downloads") {
    return [...COMMAND_QUEUE_CATEGORY_TYPES.downloads];
  }

  if (category === "scans") {
    return [...COMMAND_QUEUE_CATEGORY_TYPES.scans];
  }

  const excluded = new Set<CommandName>([
    ...COMMAND_QUEUE_CATEGORY_TYPES.downloads,
    ...COMMAND_QUEUE_CATEGORY_TYPES.scans,
  ]);

  return getCommandDefinitions()
    .map((definition) => definition.type)
    .filter((type, index, values) => values.indexOf(type) === index)
    .filter((type) => !excluded.has(type));
}

export function getVisibleSystemTaskDefinitions(): SystemTaskDefinition[] {
  return SYSTEM_TASK_DEFINITIONS.filter((definition) => definition.visibleInSystemTasks);
}

export function findScheduledSystemTaskDefinitionById(id: string): SystemTaskDefinition | null {
  const normalizedId = String(id || "").trim().toLowerCase();
  return SYSTEM_TASK_DEFINITIONS.find((definition) => definition.kind === "scheduled" && definition.id === normalizedId) ?? null;
}

export function findSystemTaskDefinitionById(id: string): SystemTaskDefinition | null {
  const normalizedId = String(id || "").trim().toLowerCase();
  return SYSTEM_TASK_DEFINITIONS.find((definition) => definition.id === normalizedId) ?? null;
}

export function findSystemTaskDefinitionByCommandName(commandName: string): SystemTaskDefinition | null {
  const normalizedName = normalizeCommandName(commandName);
  return SYSTEM_TASK_DEFINITIONS.find((definition) => normalizeCommandName(definition.commandName) === normalizedName) ?? null;
}

export function runSystemTaskById(id: string): number {
  return findSystemTaskDefinitionById(id)?.run() ?? -1;
}

export function runCommandByName(commandName: string): number {
  return findSystemTaskDefinitionByCommandName(commandName)?.run() ?? -1;
}

