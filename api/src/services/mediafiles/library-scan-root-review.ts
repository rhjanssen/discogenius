import fs from "fs";
import path from "path";
import { db, withSqliteWriteGate } from "../../database.js";
import type * as mm from "music-metadata";
import type { library_root } from "../config/naming.js";
import { getUnmappedMediaMetrics } from "../music/library-media-metrics.js";
import {
    mergeProbedAudioMetrics,
    probeAudioStreamMetrics,
    shouldProbeAudioMetrics,
} from "./audioUtils.js";
import { stripFolderMbidSuffix } from "./folder-auto-import-plan.js";
import { readFolderIdentity } from "./loose-file-labels.js";

/** Set on a file a scan only registered; the folder import replaces it with its verdict. */
export const ROOT_REVIEW_REASON = "Manual review required after root folder scan";
export const NO_CATALOG_RELEASE_REASON = "No matching release found in catalog";

/** Put a media file no library item owns in Unmapped. Returns whether it is new there. */
export async function registerUnmappedMedia(file: {
    path: string;
    rootPath: string;
    libraryRoot: library_root;
    metadata?: mm.IAudioMetadata;
}): Promise<boolean> {
    const upsertUnmappedFile = db.prepare(`
        INSERT INTO UnmappedFiles (
            file_path, relative_path, library_root, filename, extension, file_size, file_mtime_ms, duration,
            bitrate, sample_rate, bit_depth, channels, codec,
            detected_artist, detected_album, detected_track, audio_quality, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
            relative_path = excluded.relative_path,
            library_root = excluded.library_root,
            filename = excluded.filename,
            extension = excluded.extension,
            file_size = excluded.file_size,
            file_mtime_ms = excluded.file_mtime_ms,
            duration = COALESCE(excluded.duration, duration),
            bitrate = COALESCE(excluded.bitrate, bitrate),
            sample_rate = COALESCE(excluded.sample_rate, sample_rate),
            bit_depth = COALESCE(excluded.bit_depth, bit_depth),
            channels = COALESCE(excluded.channels, channels),
            codec = COALESCE(excluded.codec, codec),
            detected_artist = COALESCE(excluded.detected_artist, detected_artist),
            detected_album = COALESCE(excluded.detected_album, detected_album),
            detected_track = COALESCE(excluded.detected_track, detected_track),
            audio_quality = COALESCE(excluded.audio_quality, audio_quality),
            reason = excluded.reason,
            updated_at = CURRENT_TIMESTAMP
    `);

    const alreadyOwned = db.prepare(`SELECT 1 FROM TrackFiles
            WHERE file_path = ? OR LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        UNION ALL SELECT 1 FROM MetadataFiles
            WHERE file_path = ? OR LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        UNION ALL SELECT 1 FROM LyricFiles
            WHERE file_path = ? OR LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        UNION ALL SELECT 1 FROM ExtraFiles
            WHERE file_path = ? OR LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        LIMIT 1`);
    const owned = (file: string) => {
        const exact = path.resolve(file);
        return Boolean(alreadyOwned.get(exact, exact, exact, exact, exact, exact, exact, exact));
    };

    if (owned(file.path)) return false;
    let stats: fs.Stats;
    try {
        stats = fs.statSync(file.path);
    } catch {
        return false;
    }

    const extension = path.extname(file.path).toLowerCase();
    let metrics = getUnmappedMediaMetrics(file.metadata?.format, extension);
    if (shouldProbeAudioMetrics(file.path, metrics)) {
        const merged = mergeProbedAudioMetrics({
            duration: metrics.duration ?? undefined,
            bitrate: metrics.bitrate ?? undefined,
            sampleRate: metrics.sampleRate ?? undefined,
            bitDepth: metrics.bitDepth ?? undefined,
            channels: metrics.channels ?? undefined,
            codec: metrics.codec ?? undefined,
        }, await probeAudioStreamMetrics(file.path));
        metrics = getUnmappedMediaMetrics({
            duration: merged.duration,
            bitrate: merged.bitrate,
            sampleRate: merged.sampleRate,
            bitsPerSample: merged.bitDepth,
            numberOfChannels: merged.channels,
            codec: merged.codec,
            codecProfile: merged.codecProfile,
        }, extension);
    }

    const common = file.metadata?.common;
    const folder = readFolderIdentity(path.dirname(file.path), file.rootPath);
    // Native probes and filesystem reads happen before admission. Check
    // ownership again under the gate: an import may have finished while
    // those reads were in flight. Preserve an existing ignore decision.
    return withSqliteWriteGate(() => {
        if (owned(file.path)) return false;
        const alreadyReviewed = db.prepare("SELECT 1 FROM UnmappedFiles WHERE file_path = ?").get(file.path) !== undefined;
        upsertUnmappedFile.run(
            file.path,
            path.relative(file.rootPath, file.path),
            file.libraryRoot,
            path.basename(file.path),
            extension.replace(".", ""),
            stats.size,
            stats.mtimeMs,
            metrics.duration,
            metrics.bitrate,
            metrics.sampleRate,
            metrics.bitDepth,
            metrics.channels,
            metrics.codec,
            stripFolderMbidSuffix(common?.albumartist || common?.artist || folder.artist),
            stripFolderMbidSuffix(common?.album || folder.album),
            common?.title || path.parse(file.path).name,
            metrics.audioQuality,
            ROOT_REVIEW_REASON,
        );
        return !alreadyReviewed;
    }, "scan:root-review-file");
}
