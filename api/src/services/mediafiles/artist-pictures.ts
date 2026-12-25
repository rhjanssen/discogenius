import fs from "node:fs";
import path from "node:path";
import { withSqliteWriteGate } from "../../database.js";
import { getConfigSection } from "../config/config.js";
import { materializeMediaCoverToFile } from "../metadata/media-cover-materialization.js";
import { resolveArtistArtwork, type MediaCoverSidecarSyncResult } from "../metadata/media-cover-service.js";
import { ARTIST_BACKGROUND_NAME, LibraryFilesService } from "./library-files.js";

async function fileExists(filePath: string): Promise<boolean> {
    try {
        await fs.promises.access(filePath);
        return true;
    } catch {
        return false;
    }
}

/** The portrait and the wide background, at full resolution, in the artist's folder. */
export async function saveArtistPictures(options: {
    artistId: string;
    artistMbid: string;
    artistDir: string;
    libraryRoot: string;
    missingOnly?: boolean;
}): Promise<{ written: number; unchanged: number; failed: number }> {
    const { artistId, artistMbid, artistDir, libraryRoot } = options;
    const result = { written: 0, unchanged: 0, failed: 0 };
    const pictures = [
        { name: getConfigSection("metadata").artist_picture_name || "folder.jpg", coverTypes: ["poster", "headshot"], fileType: "cover" },
        { name: ARTIST_BACKGROUND_NAME, coverTypes: ["fanart"], fileType: "artwork" },
    ];
    for (const { name, coverTypes, fileType } of pictures) {
        const filePath = path.join(artistDir, name);
        try {
            let outcome: MediaCoverSidecarSyncResult = "unchanged";
            if (!options.missingOnly || !(await fileExists(filePath))) {
                await resolveArtistArtwork({ artistMbid, preferredCoverTypes: coverTypes });
                outcome = await materializeMediaCoverToFile({
                    libraryRoot,
                    entityId: artistMbid,
                    coverEntity: "Artist",
                    coverTypes,
                    outputPath: filePath,
                });
            }
            if (outcome === "written") result.written++;
            else result.unchanged++;
            if (!(await fileExists(filePath))) continue;
            const file = {
                artistId,
                filePath,
                libraryRoot,
                fileType,
                expectedPath: filePath,
                providerEntityType: "artist",
                canonicalArtistMbid: artistMbid,
            };
            if (LibraryFilesService.findUnchangedTrackedAssetId(file) != null) continue;
            const prepared = await LibraryFilesService.prepareTrackedAssetWrite(file);
            await withSqliteWriteGate(() => LibraryFilesService.upsertLibraryFile({ ...file, ...prepared }), "artist-pictures:file");
        } catch (error) {
            result.failed++;
            console.warn(`[ArtistPictures] Could not save ${filePath}:`, error);
        }
    }
    return result;
}
