import { enrichImportedFiles } from "../../mediafiles/downloaded-tracks-import-service.js";
import { runCleanupWorkUnit } from "../cleanup-work.js";
import type { NON_DOWNLOAD_COMMAND_NAMES } from "../command-names.js";
import { handleApplyCuration, handleCheckUpgrades, handleCurateArtist } from "./curation-handlers.js";
import { handleDownloadMissing } from "./download-missing-handler.js";
import type { CommandHandler } from "./handler-context.js";
import { handleImportProviderArtists, handleImportUnmappedFiles } from "./import-handlers.js";
import { handleLibraryBulkAction } from "./library-bulk-action-handler.js";
import {
    handleConfigPrune,
    handleMoveArtist,
    handleRenameArtist,
    handleRenameFiles,
    handleRescanFolders,
    handleRetagArtist,
    handleRetagFiles,
} from "./library-handlers.js";
import { handleDownloadPlaylist, handleHousekeeping, handleLowCouplingMaintenance, handleReconcileMediaServers, handleSyncMediaServerPlaylists } from "./maintenance-handlers.js";
import { handleFindTrack, handleRefreshArtist, handleRefreshMetadata, handleSeedVideo } from "./refresh-handlers.js";

/** One handler per command. Downloads and their imports run in the download processor. */
export const commandHandlers: { [K in (typeof NON_DOWNLOAD_COMMAND_NAMES)[number]]: CommandHandler<K> } = {
    RefreshArtist: handleRefreshArtist,
    RefreshMetadata: handleRefreshMetadata,
    SeedVideo: handleSeedVideo,
    FindTrack: handleFindTrack,
    ApplyCuration: handleApplyCuration,
    CurateArtist: handleCurateArtist,
    CheckUpgrades: handleCheckUpgrades,
    DownloadMissing: handleDownloadMissing,
    RescanFolders: handleRescanFolders,
    MoveArtist: handleMoveArtist,
    RenameArtist: handleRenameArtist,
    RenameFiles: handleRenameFiles,
    RetagArtist: handleRetagArtist,
    RetagFiles: handleRetagFiles,
    CleanupLibrary: runCleanupWorkUnit,
    EnrichImportedFiles: (job) => enrichImportedFiles(job.payload),
    ImportProviderArtists: handleImportProviderArtists,
    ImportUnmappedFiles: handleImportUnmappedFiles,
    LibraryBulkAction: handleLibraryBulkAction,
    Housekeeping: handleHousekeeping,
    ReconcileMediaServers: handleReconcileMediaServers,
    SyncMediaServerPlaylists: handleSyncMediaServerPlaylists,
    DownloadPlaylist: handleDownloadPlaylist,
    CheckHealth: handleLowCouplingMaintenance,
    CompactDatabase: handleLowCouplingMaintenance,
    SendWeeklySummary: handleLowCouplingMaintenance,
    BackupDatabase: handleLowCouplingMaintenance,
    CleanupTempFiles: handleLowCouplingMaintenance,
    UpdateLibraryMetadata: handleLowCouplingMaintenance,
    ConvertLossless: handleLowCouplingMaintenance,
    ReconcileLyrics: handleLowCouplingMaintenance,
    BackfillReplayGain: handleLowCouplingMaintenance,
    CheckFlacCompression: handleLowCouplingMaintenance,
    ConfigPrune: handleConfigPrune,
};
