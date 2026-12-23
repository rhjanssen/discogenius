import fs from "fs";
import path from "path";
import { db } from "../../database.js";
import { Config } from "../config/config.js";
import { embedVideoThumbnail } from "./audioUtils.js";
import { SUPPORTED_IMPORT_EXTENSIONS } from "./import-discovery.js";
import { resolveLibraryFileIdentity } from "./library-file-identity.js";
import { isLyricSidecarExtension } from "../extras/lyrics/lyric-sidecar.js";
import { copyFileAtomicVerified } from "./media-file-rewrite.js";
import { removeLibraryFile } from "./recycle-bin.js";

export type ImportedDirectoryMapping = {
    /** Path before the import -> TrackFiles.id, for every file imported from this directory. */
    files: Map<string, number>;
    /** Exact FK used by TrackFiles and sidecar queries. */
    artistMetadataId: number;
    /** Canonical identity used for MusicBrainz-aware resolution and tags. */
    artistMbid: string;
    albumId: string | null;
    libraryRootPath: string;
};

/** Written by a file manager, or about files whose names the import changes: worth nothing afterwards. */
const LEFTOVER_FILE = /^(?:\._.*|\.ds_store|thumbs\.db|desktop\.ini|.*\.(?:m3u8?|pls|sfv|md5|url|lnk|torrent))$/i;

function isMediaFile(name: string): boolean {
    return SUPPORTED_IMPORT_EXTENSIONS.has(path.extname(name).toLowerCase());
}

export function resolveImportedLibraryFileId(filePath: string): number | null {
    const row = db.prepare("SELECT id FROM TrackFiles WHERE file_path = ?").get(filePath) as { id: number } | undefined;
    return row?.id ?? null;
}

export async function finalizeImportedDirectories(params: {
    importedFileIds: number[];
    dirMappings: Map<string, ImportedDirectoryMapping>;
    imageFileType: "cover" | "video_thumbnail";
}): Promise<void> {
    const { importedFileIds, dirMappings, imageFileType } = params;
    const [{ LibraryFilesService, removeEmptyParents }, { RenameTrackFileService }] = await Promise.all([
        import("./library-files.js"),
        import("./rename-track-file-service.js"),
    ]);

    if (importedFileIds.length > 0) {
        try {
            await RenameTrackFileService.executeRenameFiles(importedFileIds);
        } catch (error: any) {
            console.error(`[Import] Failed to apply renames for imported items:`, error);
        }
        // Videos downloaded before their stereo audio can sit in the separated
        // library; once that audio is imported (layout=inline + association +
        // monitored stereo RG), relocate them beside the track.
        try {
            await RenameTrackFileService.relocateRelatedInlineVideosForImportedAudio(importedFileIds);
        } catch (error: any) {
            console.error(`[Import] Failed to relocate related inline videos:`, error);
        }
    }



    const normalizePath = (inputPath: string) => {
        const normalized = path.resolve(inputPath);
        return process.platform === "win32" ? normalized.toLowerCase() : normalized;
    };

    for (const [oldDir, mapping] of dirMappings.entries()) {
        if (!fs.existsSync(oldDir)) {
            continue;
        }

        const pathOf = db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").pluck();
        const importedByStem = new Map([...mapping.files].map(([source, id]) => [path.parse(source).name, pathOf.get(id) as string]));
        const destDir = path.dirname([...importedByStem.values()][0]);

        try {
            const filesInDir = fs.readdirSync(oldDir);
            // Music that stays behind for review keeps the files that go with it.
            const imported = new Set([...importedByStem.values()].map(normalizePath));
            const musicStays = filesInDir.some((entry) => isMediaFile(entry) && !imported.has(normalizePath(path.join(oldDir, entry))));
            for (const entry of filesInDir) {
                const fullPath = path.join(oldDir, entry);
                if (!fs.statSync(fullPath).isFile()) {
                    continue;
                }

                const ext = path.extname(entry).toLowerCase();
                if (isMediaFile(entry)) continue;
                const ownTrack = isLyricSidecarExtension(ext) ? importedByStem.get(path.parse(entry).name) : undefined;
                if (musicStays && !ownTrack) continue;
                if (LEFTOVER_FILE.test(entry)) {
                    removeLibraryFile(fullPath);
                    continue;
                }

                const destFile = ownTrack
                    ? path.join(path.dirname(ownTrack), `${path.parse(ownTrack).name}${ext}`)
                    : path.join(destDir, entry);
                const samePath = normalizePath(fullPath) === normalizePath(destFile);
                if (!samePath && fs.existsSync(destFile)) {
                    removeLibraryFile(fullPath);
                    continue;
                }
                const targetPath = samePath ? fullPath : destFile;

                if (!samePath) {
                    try {
                        fs.renameSync(fullPath, destFile);
                    } catch (error: any) {
                        if (error.code === "EXDEV") {
                            copyFileAtomicVerified(fullPath, destFile);
                            fs.rmSync(fullPath, { force: true });
                        } else {
                            throw error;
                        }
                    }

                    db.prepare("DELETE FROM TrackFiles WHERE file_path = ?").run(fullPath);
                    db.prepare("DELETE FROM MetadataFiles WHERE file_path = ?").run(fullPath);
                    db.prepare("DELETE FROM LyricFiles WHERE file_path = ?").run(fullPath);
                    db.prepare("DELETE FROM ExtraFiles WHERE file_path = ?").run(fullPath);
                }

                let fileType = "other";
                if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext)) {
                    fileType = imageFileType;
                } else if (isLyricSidecarExtension(ext)) {
                    fileType = "lyrics";
                } else if (ext === ".nfo") {
                    fileType = "nfo";
                }

                const stats = fs.statSync(targetPath);
                const stem = path.parse(targetPath).name;

                const siblingMediaFiles = db.prepare(`
                    SELECT id AS track_file_id, library_id, provider_id AS media_id, quality, file_path
                    FROM TrackFiles
                    WHERE artist_metadata_id = ?
                      AND file_type IN ('track', 'video')
                      AND file_path LIKE ?
                `).all(mapping.artistMetadataId, `${destDir}${path.sep}%`) as Array<{
                    track_file_id: number;
                    library_id: number | null;
                    media_id: string | null;
                    quality: string | null;
                    file_path: string;
                }>;

                const linkedMedia =
                    siblingMediaFiles.find((row) => path.parse(row.file_path).name === stem)
                    || (imageFileType === "video_thumbnail" ? siblingMediaFiles[0] || null : null);

                // `.txt` is only a lyric sidecar when it shares a stem with a
                // managed track. Other text files remain ordinary extras.
                if (fileType === "lyrics" && !linkedMedia) {
                    fileType = "other";
                }

                const sidecarIdentity = resolveLibraryFileIdentity({
                    artistId: mapping.artistMetadataId,
                    albumId: mapping.albumId,
                    mediaId: fileType === "lyrics" || fileType === "video_thumbnail" ? linkedMedia?.media_id || null : null,
                    fileType,
                    quality: linkedMedia?.quality || null,
                    libraryRoot: mapping.libraryRootPath,
                    canonicalArtistMbid: mapping.artistMbid,
                });



                LibraryFilesService.upsertLibraryFile({
                    artistId: String(mapping.artistMetadataId),
                    libraryId: linkedMedia?.library_id ?? null,
                    albumId: mapping.albumId,
                    mediaId: fileType === "lyrics" || fileType === "video_thumbnail" ? linkedMedia?.media_id || null : null,
                    trackFileId: fileType === "lyrics" || fileType === "video_thumbnail"
                      ? linkedMedia?.track_file_id ?? null
                      : null,
                    filePath: targetPath,
                    libraryRoot: mapping.libraryRootPath,
                    fileType,
                    quality: linkedMedia?.quality || null,
                    expectedPath: targetPath,
                    canonicalArtistMbid: sidecarIdentity.canonicalArtistMbid,
                    canonicalReleaseGroupMbid: sidecarIdentity.canonicalReleaseGroupMbid,
                    canonicalReleaseMbid: sidecarIdentity.canonicalReleaseMbid,
                    canonicalTrackMbid: sidecarIdentity.canonicalTrackMbid,
                    canonicalRecordingMbid: sidecarIdentity.canonicalRecordingMbid,
                    provider: sidecarIdentity.provider,
                    providerEntityType: sidecarIdentity.providerEntityType,
                    providerId: sidecarIdentity.providerId,
                    librarySlot: sidecarIdentity.librarySlot,
                    removeFromUnmapped: false,
                    fileStat: { size: stats.size, modifiedAt: stats.mtime.toISOString() },
                });

                if (fileType !== "other") {
                    LibraryFilesService.enforceTrackedAssetIdentity({
                        artistId: String(mapping.artistMetadataId),
                        albumId: mapping.albumId,
                        mediaId: fileType === "lyrics" || fileType === "video_thumbnail" ? linkedMedia?.media_id || null : null,
                        fileType,
                        libraryRoot: mapping.libraryRootPath,
                        librarySlot: sidecarIdentity.librarySlot,
                    });
                }

                if (
                    fileType === "video_thumbnail"
                    && linkedMedia?.file_path
                    && Config.getMetadataConfig().embed_video_thumbnail !== false
                ) {
                    await embedVideoThumbnail(linkedMedia.file_path, targetPath);
                }
            }
        } catch (error: any) {
            console.error(`[Import] Failed processing sidecars from ${oldDir}:`, error);
        }

        if (normalizePath(oldDir) !== normalizePath(destDir)) {
            removeEmptyParents(oldDir, mapping.libraryRootPath);
        }
    }
}
