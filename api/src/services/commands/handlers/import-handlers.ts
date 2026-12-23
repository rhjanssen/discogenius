import { FollowedArtistsImportService } from "../../providers/followed-artists-import.js";
import { CanonicalManualImportService } from "../../mediafiles/canonical-manual-import-service.js";
import { CanonicalManualVideoImportService } from "../../mediafiles/canonical-manual-video-import-service.js";
import { ManualImportService } from "../../mediafiles/manual-import-service.js";
import { DiskScanService } from "../../mediafiles/library-scan.js";
import { reconcileLyricsBatch } from "../../mediafiles/lyrics-reconcile.js";
import { losslessStorageEnabled } from "../../mediafiles/lossless-flac-encoder.js";
import { storeImportedFilesAsFlac } from "../../mediafiles/lossless-library-conversion.js";
import { db, withSqliteWriteGate } from "../../../database.js";
import { getConfigSection } from "../../config/config.js";
import { queueArtistIntake } from "../../music/artist-workflow.js";
import { syncLibraryArtistMonitoring } from "../../music/managed-artists.js";
import { appEvents, AppEvent } from "../app-events.js";
import type { CommandHandler } from "./handler-context.js";

/**
 * Import distinct artists from a provider list (followed artists, a playlist,
 * favorite tracks, or a home-screen mix) as monitored artists, queueing a
 * per-artist refresh for each. Runs on a command worker so the long per-artist
 * loop (MB identity resolve + canonical sync + monitor) never blocks the main
 * HTTP/SSE thread. Per-artist progress is emitted as IMPORT_ARTISTS_PROGRESS
 * events (bridged from the worker to the main thread) for the import modal's SSE
 * stream to relay.
 */
export const handleImportProviderArtists: CommandHandler<"ImportProviderArtists"> = async (job, ctx) => {
    const { providerId, importCategory, importListId, importLabel, importArtistIds } = job.payload;
    const label = importLabel || importCategory;

    ctx.updateCommandDescription(job, {
        progress: 2,
        description: `Importing artists from ${label}`,
    });

    const summary = await FollowedArtistsImportService.importArtists({
        providerId,
        selection: { category: importCategory, listId: importListId },
        providerArtistIds: importArtistIds,
        onEvent: (event) => {
            const { type, ...data } = event;
            appEvents.emit(AppEvent.IMPORT_ARTISTS_PROGRESS, {
                commandId: job.id,
                event: type,
                data: data as Record<string, unknown>,
            });
            const total = Number((data as { total?: number }).total);
            const progress = Number((data as { progress?: number }).progress);
            if (type === "artist-progress" && total > 0) {
                ctx.updateCommandDescription(job, {
                    progress: Math.min(99, Math.round((progress / total) * 100)),
                });
            }
        },
    });

    // Terminal event so SSE subscribers can resolve and close the stream.
    appEvents.emit(AppEvent.IMPORT_ARTISTS_PROGRESS, {
        commandId: job.id,
        event: "complete",
        data: summary as unknown as Record<string, unknown>,
    });
    ctx.updateCommandDescription(job, { progress: 100, description: summary.message });
};

function artistOfEdition(libraryId: number, editionId: number): { mbid: string; name: string; inLibrary: number } | undefined {
    return db.prepare(`
        SELECT artist.mbid, artist.name,
               EXISTS (SELECT 1 FROM LibraryArtists member WHERE member.library_id = ? AND member.artist_metadata_id = artist.id) AS inLibrary
        FROM AlbumEditions edition
        JOIN Albums album ON album.id = edition.release_group_id
        JOIN ArtistMetadata artist ON artist.id = album.artist_metadata_id
        WHERE edition.id = ?
    `).get(libraryId, editionId) as { mbid: string; name: string; inLibrary: number } | undefined;
}

export const handleImportUnmappedFiles: CommandHandler<"ImportUnmappedFiles"> = async (job, ctx) => {
    const items = Array.isArray(job.payload.items) ? job.payload.items : [];
    const canonical = job.payload.canonical;
    const canonicalVideo = job.payload.canonicalVideo;

    if (items.length > 0) {
        throw new Error(
            "Legacy provider-keyed manual import is no longer supported; select a canonical MusicBrainz Track or Video Recording",
        );
    }
    if (!canonical && !canonicalVideo) {
        ctx.updateCommandDescription(job, {
            progress: 100,
            description: "No unmapped files to import",
        });
        return;
    }

    const importCount = canonical?.mappings.length ?? canonicalVideo?.mappings.length ?? 0;
    ctx.updateCommandDescription(job, {
        progress: 5,
        description: `Importing ${importCount} mapped file${importCount === 1 ? "" : "s"}`,
    });

    const legacyImporter = (legacyItems: Array<{ id: number; providerId: string }>, options?: { libraryRootPath?: string; forceCanonicalTags?: boolean; onImportedFiles?: (files: Record<string, number>) => void | Promise<void> }) =>
        new ManualImportService().bulkImportUnmapped(legacyItems, options);
    const artist = canonical ? artistOfEdition(canonical.libraryId, canonical.editionId) : undefined;
    const summary = canonical
        ? await new CanonicalManualImportService(
            db,
            legacyImporter,
        ).import({
            ...canonical,
            applyStandardTags: job.payload.applyStandardTags === true,
        })
        : await new CanonicalManualVideoImportService(
            db,
            legacyImporter,
        ).import(canonicalVideo!);

    if (artist && !artist.inLibrary && summary.imported > 0) {
        const follow = getConfigSection("monitoring").monitor_new_artists;
        await withSqliteWriteGate(() => {
            if (follow) syncLibraryArtistMonitoring(artist.mbid, true);
            queueArtistIntake({ artistId: artist.mbid, artistName: artist.name, monitored: follow });
        }, "manual-import:new-artist");
    }

    const reported = summary.importedFileIds;
    const fileIds = (reported instanceof Map ? [...reported.values()] : Object.values(reported ?? {}))
        .filter((id): id is number => Number.isInteger(id));
    const storedAsFlac = canonical && losslessStorageEnabled()
        ? await storeImportedFilesAsFlac(fileIds, { role: "import", commandId: job.id, reason: "store manual import as FLAC" })
        : 0;

    // The folder also gets the covers, NFO files and lyrics a download gets.
    if (artist && fileIds.length > 0) {
        await DiskScanService.fillMissingMetadataFiles(artist.mbid);
        await reconcileLyricsBatch(fileIds, { role: "import", commandId: job.id, reason: "lyrics of a manual import" });
    }

    // Report what actually happened, not a blanket success — a silent no-op
    // (nothing resolved, all duplicates) must be visible in the activity log.
    const parts: string[] = [];
    if (summary.imported > 0) parts.push(`Imported ${summary.imported} file${summary.imported === 1 ? "" : "s"}`);
    if (storedAsFlac > 0) parts.push(`${storedAsFlac} stored as FLAC`);
    if (summary.duplicates > 0) parts.push(`${summary.duplicates} already in library`);
    if (summary.skipped > 0) parts.push(`${summary.skipped} could not be matched`);
    const description = parts.length > 0 ? parts.join(" · ") : "No files were imported";

    ctx.updateCommandDescription(job, { progress: 100, description });
};
