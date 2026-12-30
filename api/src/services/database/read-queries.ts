import { creditedAlbums } from "../music/credited-scope.js";
import { listLibraryMixes, readLibraryMix } from "../music/library-mixes.js";
import { listMissingEditions } from "../music/missing-editions-service.js";
import { readLibraryStats } from "../music/library-stats-reader.js";
import { AlbumQueryService } from "../music/album-query-service.js";
import { ArtistQueryService } from "../music/artist-query-service.js";
import { readStaleReleases } from "../music/matcher-replay-service.js";
import { readTracks, selectTrackPage } from "../music/track-query-service.js";
import { listVideos } from "../music/video-query-service.js";
import { resolveRemoteSearchLocalStatus, runLocalSearch } from "../music/search-query-service.js";
import { DownloadQueueQueryService } from "../download/download-queue-query-service.js";
import { getActivityPage, getActivitySummary, getCommandHistory, mapJob } from "../commands/command-history.js";
import { CommandManager } from "../commands/command.js";
import { CommandQueueManager, type CommandName } from "../commands/command-queue-manager.js";
import { listFileHistory } from "../commands/history-events.js";
import { collectHealthDiagnosticsSnapshot } from "../commands/health.js";
import { readDerivativeMatches } from "../metadata/derivative-release.js";
import { ProviderArtistIdentityService } from "../metadata/provider-artist-identity-service.js";
import { listProviderAuthPublic } from "../providers/provider-auth-state.js";
import { editionReleaseGroups, identifiedFiles } from "../media-servers/identified-files.js";
import { previewUnmonitoredFiles } from "../mediafiles/unmonitored-file-settlement.js";
import { RenameTrackFileService } from "../mediafiles/rename-track-file-service.js";
import { db } from "../../database.js";

/**
 * The reads behind lists, pages and status. On a cold hard disk one of these
 * can take seconds, so `runRead` answers them on a read worker. They must not
 * write, and arguments and results have to survive a structured clone.
 */
export const READ_QUERIES = {
  libraryStats: () => readLibraryStats(db),
  missingEditions: listMissingEditions,
  artists: ArtistQueryService.listArtists.bind(ArtistQueryService),
  artistPage: ArtistQueryService.getArtistPage.bind(ArtistQueryService),
  selectAlbums: AlbumQueryService.selectAlbumPage.bind(AlbumQueryService),
  readAlbums: AlbumQueryService.readAlbums.bind(AlbumQueryService),
  albumPage: AlbumQueryService.getAlbumPage.bind(AlbumQueryService),
  selectTracks: selectTrackPage,
  readTracks,
  videos: listVideos,
  localSearch: runLocalSearch,
  remoteSearchLocalStatus: resolveRemoteSearchLocalStatus,
  queuePage: DownloadQueueQueryService.getQueue.bind(DownloadQueueQueryService),
  queueHistory: DownloadQueueQueryService.getQueueHistory.bind(DownloadQueueQueryService),
  queueCounts: DownloadQueueQueryService.getQueueCounts.bind(DownloadQueueQueryService),
  activeProgress: DownloadQueueQueryService.getActiveProgress.bind(DownloadQueueQueryService),
  commandHistory: getCommandHistory,
  liveCommands: (
    limit: number,
    offset: number,
    filters?: { types?: readonly CommandName[]; statuses?: readonly ("queued" | "started")[] },
  ) => ({
    total: CommandQueueManager.countLive(filters),
    items: CommandQueueManager.listLive(limit, offset, filters).map((job) => mapJob(job)),
  }),
  activity: getActivityPage,
  fileHistory: listFileHistory,
  health: collectHealthDiagnosticsSnapshot,
  providerAuth: listProviderAuthPublic,
  statusOverview: () => ({
    taskQueueStats: CommandQueueManager.getStats(),
    activity: getActivitySummary(),
    commandStats: CommandManager.getTaskQueueStats(),
    runningCommands: CommandManager.getRunningCommands().map((c) => ({
      id: c.id,
      type: c.name,
      name: c.definition.name,
      isExclusive: c.definition.isExclusive,
      isTypeExclusive: c.definition.isTypeExclusive,
      requiresDiskAccess: c.definition.requiresDiskAccess,
    })),
  }),
  staleReleases: readStaleReleases,
  derivativeMatches: (artistMbid: string) => readDerivativeMatches(db, artistMbid),
  libraryMixes: () => listLibraryMixes(),
  libraryMix: (listId: string) => readLibraryMix(listId),
  identifiedFiles,
  editionReleaseGroups,
  renameActions: RenameTrackFileService.getRenameActions.bind(RenameTrackFileService),
  unmonitoredFiles: () => previewUnmonitoredFiles(),
  creditedAlbums: () => creditedAlbums(db),
  unmatchedArtists: () => ({
    unmatchedArtistTotal: ProviderArtistIdentityService.countUnmatched(),
    unmatchedArtists: ProviderArtistIdentityService.listUnmatched({ limit: 50, offset: 0 }),
  }),
};

export type ReadQueries = typeof READ_QUERIES;
export type ReadName = keyof ReadQueries;
