import { retrySqliteBusyAsync, withSqliteWriteGate } from "../../database.js";
import { RefreshArtistService } from "./refresh-artist-service.js";
import { DiskScanService, type ScanPhaseTimings, type ScanResult } from "../mediafiles/library-scan.js";
import { parseScanFileFilter } from "../mediafiles/scan-file-filter.js";
import { CurationService } from "./curation-service.js";
import { DownloadMissingService, type DownloadMissingResult } from "./download-missing-service.js";
import { ArtistStatisticsService } from "./artist-statistics-service.js";
import { isArtistLibraryMonitored } from "./managed-artists.js";
import { getArtistWorkflowPhases, type ArtistWorkflow } from "./artist-workflow.js";
import { appEvents, AppEvent } from "../commands/app-events.js";
import { CommandTrigger } from "../commands/command-trigger.js";
import type { RescanFoldersCommand } from "../commands/command-bodies.js";

export interface ExecuteArtistPipelineOptions {
    artistId: string;
    artistName?: string;
    workflow: ArtistWorkflow;
    monitorArtist?: boolean;
    monitorAlbums?: boolean;
    hydrateCatalog?: boolean;
    hydrateAlbumTracks?: boolean;
    forceUpdate?: boolean;
    skipMetadataBackfill?: boolean;
    monitoringCycle?: RescanFoldersCommand["monitoringCycle"];
    commandId?: number;
    workerId?: string;
    trigger?: number;
    priority?: number;
    onProgress?: (progress: number, phaseDescription: string) => void;
    yieldToEventLoop?: () => Promise<void>;
    isCancelled?: () => boolean;
}

export interface ArtistPipelinePhaseTimings {
    totalMs: number;
    metadataRefreshMs: number;
    providerMatchingMs: number;
    folderScanMs: number;
    metadataBackfillMs: number;
    curationMs: number;
    queueDownloadsMs: number;
    statsRefreshMs: number;
    statsRefreshCount: number;
    scanPhases?: ScanPhaseTimings;
}

export interface ArtistPipelineResult {
    artistId: string;
    artistMbid: string | null;
    metadataChanged: boolean;
    isNewArtist: boolean;
    scanResult?: ScanResult;
    downloadsQueued?: DownloadMissingResult;
    phaseTimings?: ArtistPipelinePhaseTimings;
}

export class ArtistPipelineService {
    static async executeArtistIntake(
        artistId: string,
        options: Partial<ExecuteArtistPipelineOptions> = {},
    ): Promise<ArtistPipelineResult> {
        return this.executePipeline({
            artistId,
            workflow: "monitoring-intake",
            ...options,
        });
    }

    static async executePipeline(options: ExecuteArtistPipelineOptions): Promise<ArtistPipelineResult> {
        const pipelineStart = performance.now();
        const roundMs = (ms: number) => Math.round(Math.max(0, ms) * 100) / 100;
        const phaseTimings: ArtistPipelinePhaseTimings = {
            totalMs: 0,
            metadataRefreshMs: 0,
            providerMatchingMs: 0,
            folderScanMs: 0,
            metadataBackfillMs: 0,
            curationMs: 0,
            queueDownloadsMs: 0,
            statsRefreshMs: 0,
            statsRefreshCount: 0,
        };
        const refreshStatsTimed = async (id: string) => {
            const start = performance.now();
            await ArtistStatisticsService.refreshAsync([id]);
            phaseTimings.statsRefreshMs = roundMs(phaseTimings.statsRefreshMs + (performance.now() - start));
            phaseTimings.statsRefreshCount += 1;
        };
        const finalizeTimings = () => {
            phaseTimings.totalMs = roundMs(performance.now() - pipelineStart);
            return phaseTimings;
        };

        const { artistId, workflow } = options;
        const artistName = options.artistName || artistId;
        const phases = getArtistWorkflowPhases(workflow);
        const isCancelled = options.isCancelled ?? (() => false);

        options.onProgress?.(5, "preparing artist refresh");

        // ---------------------------------------------------------------------
        // Phase 1: Metadata Refresh
        // ---------------------------------------------------------------------
        let phaseStart = performance.now();
        const refreshResult = await RefreshArtistService.refreshArtist(artistId, {
            monitorArtist: options.monitorArtist ?? phases.monitorArtist,
            monitorAlbums: options.monitorAlbums ?? (phases.curate || phases.backfillMetadata || phases.queueDownloads),
            hydrateCatalog: options.hydrateCatalog ?? phases.refreshMetadata,
            hydrateAlbumTracks: options.hydrateAlbumTracks ?? (phases.curate || phases.backfillMetadata || phases.queueDownloads),
            forceUpdate: options.forceUpdate ?? false,
            deferProviderMatching: true,
            progress: (event) => {
                if (event.kind === "status") {
                    options.onProgress?.(10, event.message || "refreshing metadata");
                } else if (event.kind === "album") {
                    const total = Math.max(event.total, 1);
                    const index = Math.min(event.index, total);
                    const progress = Math.min(20, 10 + Math.floor((index / total) * 10));
                    options.onProgress?.(progress, `refreshing metadata (${index}/${total})`);
                }
            },
        });
        phaseTimings.metadataRefreshMs = roundMs(performance.now() - phaseStart);

        await refreshStatsTimed(artistId);

        if (isCancelled()) {
            return {
                artistId,
                artistMbid: refreshResult.artistMbid,
                metadataChanged: refreshResult.metadataChanged,
                isNewArtist: refreshResult.isNewArtist,
                phaseTimings: finalizeTimings(),
            };
        }

        const isMonitored = isArtistLibraryMonitored(artistId);
        if (!isMonitored) {
            await withSqliteWriteGate(() => RefreshArtistService.markArtistRefreshComplete(artistId), "artist-pipeline:refresh-complete");
            options.onProgress?.(100, "metadata refresh complete (unmonitored)");
            return {
                artistId,
                artistMbid: refreshResult.artistMbid,
                metadataChanged: refreshResult.metadataChanged,
                isNewArtist: refreshResult.isNewArtist,
                phaseTimings: finalizeTimings(),
            };
        }

        // ---------------------------------------------------------------------
        // Phase 2: Provider Matching
        // ---------------------------------------------------------------------
        options.onProgress?.(25, "matching provider availability");

        phaseStart = performance.now();
        await RefreshArtistService.matchArtistProviders(
            artistId,
            refreshResult.artistMbid ?? null,
            {
                forceUpdate: options.forceUpdate ?? false,
                progress: (event) => {
                    if (event.kind === "albums_total") {
                        options.onProgress?.(
                            event.total > 0 ? 30 : 45,
                            event.total > 0
                                ? `found ${event.total} provider releases`
                                : "no provider releases found",
                        );
                        return;
                    }
                    if (event.kind === "album") {
                        const total = Math.max(event.total, 1);
                        const progress = Math.min(48, 30 + Math.round((event.index / total) * 18));
                        options.onProgress?.(
                            progress,
                            `fetching tracklists (${event.index}/${event.total})`,
                        );
                        return;
                    }
                    if (event.kind === "album_tracks") {
                        const total = Math.max(event.total, 1);
                        const progress = Math.min(52, 48 + Math.round((event.index / total) * 4));
                        options.onProgress?.(
                            progress,
                            `scanning tracks (${event.index}/${event.total}: ${event.title})`,
                        );
                        return;
                    }
                    if (event.kind === "matching") {
                        const total = Math.max(event.total, 1);
                        const progress = Math.min(85, 52 + Math.round((event.index / total) * 33));
                        options.onProgress?.(progress, event.message);
                        return;
                    }
                    if (event.kind === "status") {
                        options.onProgress?.(52, event.message);
                    }
                },
            },
            refreshResult.shouldHydrateCatalog,
        );

        if (refreshResult.shouldHydrateCatalog) {
            await withSqliteWriteGate(() => RefreshArtistService.markArtistRefreshComplete(artistId), "artist-pipeline:refresh-complete");
        }
        phaseTimings.providerMatchingMs = roundMs(performance.now() - phaseStart);

        await refreshStatsTimed(artistId);

        if (isCancelled()) {
            return {
                artistId,
                artistMbid: refreshResult.artistMbid,
                metadataChanged: refreshResult.metadataChanged,
                isNewArtist: refreshResult.isNewArtist,
                phaseTimings: finalizeTimings(),
            };
        }

        appEvents.emit(AppEvent.ARTIST_REFRESH_COMPLETE, {
            commandId: options.commandId,
            workerId: options.workerId,
            artistId,
            artistName,
            workflow,
            scanLibrary: phases.scanLibrary,
            metadataChanged: refreshResult.metadataChanged,
            isNewArtist: refreshResult.isNewArtist,
            monitoringCycle: options.monitoringCycle,
            trigger: options.trigger ?? CommandTrigger.Unspecified,
            priority: options.priority ?? 0,
            handledInline: true,
        });

        // ---------------------------------------------------------------------
        // Phase 3: Folder Scan (if scanLibrary phase is true)
        // ---------------------------------------------------------------------
        let scanResult: ScanResult | undefined;
        if (phases.scanLibrary) {
            options.onProgress?.(55, "scanning artist folder");

            const filter = parseScanFileFilter(
                refreshResult.metadataChanged || refreshResult.isNewArtist ? "matched" : "known",
                "matched",
            );

            phaseStart = performance.now();
            scanResult = await DiskScanService.scan({
                artistIds: [artistId],
                filter,
                trackUnmappedFiles: true,
                onProgress: (event) => {
                    const p = Math.min(72, 55 + Math.round((event.progress / 100) * 17));
                    options.onProgress?.(p, `scanning files - ${event.message}`);
                },
            });
            phaseTimings.folderScanMs = roundMs(performance.now() - phaseStart);
            if (scanResult.phaseTimings) {
                phaseTimings.scanPhases = scanResult.phaseTimings;
            }

            if (!options.skipMetadataBackfill) {
                options.onProgress?.(72, "backfilling metadata files");
                phaseStart = performance.now();
                try {
                    await DiskScanService.fillMissingMetadataFiles(
                        artistId,
                        (message) => options.onProgress?.(72, `backfilling metadata files - ${message}`),
                    );
                } catch (error) {
                    console.warn(`[ArtistPipelineService] Failed to backfill metadata files for artist ${artistId}:`, error);
                }
                phaseTimings.metadataBackfillMs = roundMs(performance.now() - phaseStart);
            }

            await refreshStatsTimed(artistId);

            if (isCancelled()) {
                return {
                    artistId,
                    artistMbid: refreshResult.artistMbid,
                    metadataChanged: refreshResult.metadataChanged,
                    isNewArtist: refreshResult.isNewArtist,
                    scanResult,
                    phaseTimings: finalizeTimings(),
                };
            }

            appEvents.emit(AppEvent.ARTIST_SCANNED, {
                commandId: options.commandId,
                workerId: options.workerId,
                artistId,
                artistName,
                workflow,
                monitoringCycle: options.monitoringCycle,
                skipCuration: !phases.curate,
                skipMetadataBackfill: options.skipMetadataBackfill ?? false,
                trigger: options.trigger ?? CommandTrigger.Unspecified,
                priority: options.priority ?? 0,
                handledInline: true,
            });
        }

        // ---------------------------------------------------------------------
        // Phase 4: Curation (if curate phase is true)
        // ---------------------------------------------------------------------
        if (phases.curate) {
            options.onProgress?.(75, "applying release monitoring rules");

            phaseStart = performance.now();
            await CurationService.processAll(artistId);
            phaseTimings.curationMs = roundMs(performance.now() - phaseStart);
            await refreshStatsTimed(artistId);

            if (isCancelled()) {
                return {
                    artistId,
                    artistMbid: refreshResult.artistMbid,
                    metadataChanged: refreshResult.metadataChanged,
                    isNewArtist: refreshResult.isNewArtist,
                    scanResult,
                    phaseTimings: finalizeTimings(),
                };
            }

            appEvents.emit(AppEvent.ARTIST_CURATED, {
                commandId: options.commandId,
                workerId: options.workerId,
                artistId,
                artistName,
                workflow,
                monitoringCycle: options.monitoringCycle,
                trigger: options.trigger ?? CommandTrigger.Unspecified,
                priority: options.priority ?? 0,
                handledInline: true,
            });
        }

        // ---------------------------------------------------------------------
        // Phase 5: Queue Missing Downloads (if queueDownloads && monitoring-intake)
        // ---------------------------------------------------------------------
        let downloadsQueued: DownloadMissingResult | undefined;
        if (phases.queueDownloads && workflow === "monitoring-intake") {
            options.onProgress?.(90, "checking and queueing missing downloads");
            phaseStart = performance.now();
            downloadsQueued = await retrySqliteBusyAsync(
                () => DownloadMissingService.queueMonitoredItems(artistId),
            );
            phaseTimings.queueDownloadsMs = roundMs(performance.now() - phaseStart);
            await refreshStatsTimed(artistId);
            const total = (downloadsQueued?.albums ?? 0) + (downloadsQueued?.tracks ?? 0) + (downloadsQueued?.videos ?? 0);
            options.onProgress?.(
                100,
                total > 0
                    ? `intake complete - queued ${total} missing download(s)`
                    : (downloadsQueued?.alreadyQueued ?? 0) > 0
                        ? `intake complete - ${downloadsQueued?.alreadyQueued} download(s) already queued`
                        : "intake complete - library up to date",
            );
        } else {
            options.onProgress?.(100, "artist processing complete");
        }

        return {
            artistId,
            artistMbid: refreshResult.artistMbid,
            metadataChanged: refreshResult.metadataChanged,
            isNewArtist: refreshResult.isNewArtist,
            scanResult,
            downloadsQueued,
            phaseTimings: finalizeTimings(),
        };
    }
}
