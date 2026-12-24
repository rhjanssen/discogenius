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
import { DAMAGED_FILE_REASON } from "./audio-damage.js";
import { stripFolderMbidSuffix } from "./folder-auto-import-plan.js";
import { readFileNames, readFolderIdentity } from "./loose-file-labels.js";

/** Set on a file a scan only registered; the folder import replaces it with its verdict. */
export const ROOT_REVIEW_REASON = "Manual review required after root folder scan";
export const NO_CATALOG_RELEASE_REASON = "No matching release found in catalog";

export const AUDIO_EXTENSIONS = new Set([".flac", ".m4a", ".mp3", ".aac", ".wav", ".ogg", ".opus", ".aif", ".aiff", ".wma", ".ape", ".mp2"]);

export type UnmappedMetrics = ReturnType<typeof getUnmappedMediaMetrics>;

/** Add or refresh one row of the Unmapped list. What an earlier look found stays when this one found nothing. */
export function saveUnmappedFile(file: {
    path: string;
    relativePath: string;
    libraryRoot: string;
    stats: fs.Stats;
    metrics: UnmappedMetrics;
    artist: string | null;
    album: string | null;
    title: string | null;
    reason: string;
}): void {
    db.prepare(`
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
    `).run(
        file.path, file.relativePath, file.libraryRoot, path.basename(file.path), path.extname(file.path).slice(1).toLowerCase(), file.stats.size, file.stats.mtimeMs,
        file.metrics.duration, file.metrics.bitrate, file.metrics.sampleRate, file.metrics.bitDepth, file.metrics.channels, file.metrics.codec,
        file.artist, file.album, file.title, file.metrics.audioQuality, file.reason,
    );
}

/** The properties of a file: from its headers, and from ffprobe where those say too little. */
export async function measureUnmappedMedia(filePath: string, format: mm.IFormat | undefined): Promise<UnmappedMetrics> {
    const metrics = getUnmappedMediaMetrics(format);
    if (!shouldProbeAudioMetrics(filePath, metrics)) return metrics;
    const merged = mergeProbedAudioMetrics({
        duration: metrics.duration ?? undefined,
        bitrate: metrics.bitrate ?? undefined,
        sampleRate: metrics.sampleRate ?? undefined,
        bitDepth: metrics.bitDepth ?? undefined,
        channels: metrics.channels ?? undefined,
        codec: metrics.codec ?? undefined,
    }, await probeAudioStreamMetrics(filePath));
    return getUnmappedMediaMetrics({
        duration: merged.duration,
        bitrate: merged.bitrate,
        sampleRate: merged.sampleRate,
        bitsPerSample: merged.bitDepth,
        numberOfChannels: merged.channels,
        codec: merged.codec,
        codecProfile: merged.codecProfile,
    });
}

export function isUnreadableAudio(filePath: string, metrics: UnmappedMetrics): boolean {
    return !metrics.codec && AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/** The title in a file name, for a file without a title tag: "08 - Teach Me Tonight". */
export function titleFromFileName(filePath: string): string | null {
    return readFileNames([path.basename(filePath)])[0].title || null;
}

/** Put a media file no library item owns in Unmapped. Returns whether it is new there. */
export async function registerUnmappedMedia(file: {
    path: string;
    rootPath: string;
    libraryRoot: library_root;
    metadata?: mm.IAudioMetadata;
}): Promise<boolean> {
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

    const metrics = await measureUnmappedMedia(file.path, file.metadata?.format);
    const common = file.metadata?.common;
    const folder = readFolderIdentity(path.dirname(file.path), file.rootPath);
    // Native probes and filesystem reads happen before admission. Check
    // ownership again under the gate: an import may have finished while
    // those reads were in flight. Preserve an existing ignore decision.
    return withSqliteWriteGate(() => {
        if (owned(file.path)) return false;
        const alreadyReviewed = db.prepare("SELECT 1 FROM UnmappedFiles WHERE file_path = ?").get(file.path) !== undefined;
        saveUnmappedFile({
            path: file.path,
            relativePath: path.relative(file.rootPath, file.path),
            libraryRoot: file.libraryRoot,
            stats,
            metrics,
            artist: stripFolderMbidSuffix(common?.albumartist || common?.artist || folder.artist),
            album: stripFolderMbidSuffix(common?.album || folder.album),
            title: common?.title || titleFromFileName(file.path),
            reason: isUnreadableAudio(file.path, metrics) ? DAMAGED_FILE_REASON : ROOT_REVIEW_REASON,
        });
        return !alreadyReviewed;
    }, "scan:root-review-file");
}
