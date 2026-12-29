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
import { isReservedLibraryDirectory } from "./library-paths.js";
import { readFileNames, readFolderIdentity } from "./loose-file-labels.js";
import { isCaseInsensitivePath } from "./path-utils.js";

/** Exact UNIQUE-index ownership check across all library file tables. */
export const OWNED_FILE_EXACT_SQL = `SELECT 1 FROM TrackFiles WHERE file_path = ?
        UNION ALL SELECT 1 FROM MetadataFiles WHERE file_path = ?
        UNION ALL SELECT 1 FROM LyricFiles WHERE file_path = ?
        UNION ALL SELECT 1 FROM ExtraFiles WHERE file_path = ?
        LIMIT 1`;

/** Case/slash-folded ownership check using only expression indexes on every table. */
export const OWNED_FILE_FOLDED_SQL = `SELECT 1 FROM TrackFiles
            WHERE LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        UNION ALL SELECT 1 FROM MetadataFiles
            WHERE LOWER(REPLACE(relative_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
              AND LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        UNION ALL SELECT 1 FROM LyricFiles
            WHERE LOWER(REPLACE(relative_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
              AND LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        UNION ALL SELECT 1 FROM ExtraFiles
            WHERE LOWER(REPLACE(relative_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
              AND LOWER(REPLACE(file_path, '\\', '/')) = LOWER(REPLACE(?, '\\', '/'))
        LIMIT 1`;

/** Set on a file a scan only registered; the folder import replaces it with its verdict. */
export const ROOT_REVIEW_REASON = "Manual review required after root folder scan";
export const NO_CATALOG_RELEASE_REASON = "No matching release found in catalog";

export const AUDIO_EXTENSIONS = new Set([".flac", ".m4a", ".mp3", ".aac", ".wav", ".ogg", ".opus", ".aif", ".aiff", ".wma", ".ape", ".mp2"]);

export type UnmappedMetrics = ReturnType<typeof getUnmappedMediaMetrics>;

function directorySegments(value: string): string[] {
    return value.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1);
}

/** True when a file sits inside `.discogenius-staging` (or another reserved library directory). */
export function hasReservedDirectorySegment(
    filePath: string,
    rootPath?: string | null,
    relativePath?: string | null,
): boolean {
    if (directorySegments(filePath).some((segment) => segment.toLowerCase().startsWith(".discogenius-"))) {
        return true;
    }
    if (relativePath && directorySegments(relativePath).some(isReservedLibraryDirectory)) {
        return true;
    }
    if (rootPath && (path.isAbsolute(rootPath) || /^[A-Za-z]:[\\/]/.test(rootPath))) {
        const rel = path.relative(rootPath, filePath);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
            return directorySegments(rel).some(isReservedLibraryDirectory);
        }
    }
    return false;
}

/** Delete UnmappedFiles rows whose paths point inside `.discogenius-*` staging directories. */
export function pruneReservedUnmappedFiles(): number {
    const rows = db.prepare(`
        SELECT id, file_path, relative_path, library_root
        FROM UnmappedFiles
        WHERE LOWER(file_path) LIKE '%.discogenius-%'
           OR LOWER(relative_path) LIKE '%.discogenius-%'
    `).all() as Array<{ id: number; file_path: string; relative_path: string | null; library_root: string }>;
    const toDelete = rows.filter((row) =>
        hasReservedDirectorySegment(row.file_path, row.library_root, row.relative_path),
    );
    if (toDelete.length === 0) return 0;
    const remove = db.prepare("DELETE FROM UnmappedFiles WHERE id = ?");
    return db.transaction(() => {
        let removed = 0;
        for (const row of toDelete) {
            removed += remove.run(row.id).changes;
        }
        return removed;
    })();
}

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
            detected_artist = COALESCE(NULLIF(TRIM(excluded.detected_artist), ''), NULLIF(TRIM(detected_artist), '')),
            detected_album = COALESCE(NULLIF(TRIM(excluded.detected_album), ''), NULLIF(TRIM(detected_album), '')),
            detected_track = COALESCE(NULLIF(TRIM(excluded.detected_track), ''), NULLIF(TRIM(detected_track), '')),
            audio_quality = COALESCE(NULLIF(TRIM(excluded.audio_quality), ''), NULLIF(TRIM(audio_quality), '')),
            reason = excluded.reason,
            updated_at = CURRENT_TIMESTAMP
    `).run(
        file.path, file.relativePath, file.libraryRoot, path.basename(file.path), path.extname(file.path).slice(1).toLowerCase(), file.stats.size, file.stats.mtimeMs,
        file.metrics.duration, file.metrics.bitrate, file.metrics.sampleRate, file.metrics.bitDepth, file.metrics.channels, file.metrics.codec,
        file.artist?.trim() || null, file.album?.trim() || null, file.title?.trim() || null, file.metrics.audioQuality, file.reason,
    );
}

/** The properties of a file: from its headers, and from ffprobe where those say too little. */
export async function measureUnmappedMedia(filePath: string, format: mm.IFormat | undefined): Promise<UnmappedMetrics> {
    const metrics = getUnmappedMediaMetrics(format);
    if (!shouldProbeAudioMetrics(filePath, metrics) && metrics.audioQuality != null) return metrics;
    const merged = mergeProbedAudioMetrics({
        duration: metrics.duration ?? undefined,
        bitrate: metrics.bitrate ?? undefined,
        sampleRate: metrics.sampleRate ?? undefined,
        bitDepth: metrics.bitDepth ?? undefined,
        channels: metrics.channels ?? undefined,
        codec: metrics.codec ?? undefined,
        codecProfile: format?.codecProfile ?? undefined,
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

export function unreadableAudioReason(
    filePath: string,
    metrics: UnmappedMetrics,
    fileSize?: number | null,
): string | null {
    if (!AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return null;
    if (fileSize === 0) return "empty file (0 bytes)";
    if (metrics.duration != null && metrics.duration <= 0) return "zero or invalid duration";
    if (!metrics.codec) return "unreadable codec";
    return null;
}

export function isUnreadableAudio(
    filePath: string,
    metrics: UnmappedMetrics,
    fileSize?: number | null,
): boolean {
    return unreadableAudioReason(filePath, metrics, fileSize) !== null;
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
    const exact = path.resolve(file.path);
    const relativePath = path.relative(file.rootPath, file.path);
    const caseInsensitive = isCaseInsensitivePath(exact);
    const exactOwned = db.prepare(OWNED_FILE_EXACT_SQL);
    const foldedOwned = caseInsensitive ? db.prepare(OWNED_FILE_FOLDED_SQL) : null;
    const owned = () => {
        if (exactOwned.get(exact, exact, exact, exact)) return true;
        if (!foldedOwned) return false;
        return Boolean(foldedOwned.get(exact, relativePath, exact, relativePath, exact, relativePath, exact));
    };

    if (hasReservedDirectorySegment(file.path, file.rootPath)) return false;
    if (owned()) return false;
    let stats: fs.Stats;
    try {
        stats = await fs.promises.stat(file.path);
    } catch {
        return false;
    }

    const metrics = await measureUnmappedMedia(file.path, file.metadata?.format);
    const damageReason = unreadableAudioReason(file.path, metrics, stats.size);
    if (damageReason) {
        console.warn(`[LibraryScan] Marking unmapped audio damaged (${damageReason}): ${file.path}`);
    }
    const common = file.metadata?.common;
    const folder = readFolderIdentity(path.dirname(file.path), file.rootPath);
    // Native probes and filesystem reads happen before admission. Check
    // ownership again under the gate: an import may have finished while
    // those reads were in flight. Preserve an existing ignore decision.
    return withSqliteWriteGate(() => {
        if (owned()) return false;
        const alreadyReviewed = db.prepare("SELECT 1 FROM UnmappedFiles WHERE file_path = ?").get(file.path) !== undefined;
        saveUnmappedFile({
            path: file.path,
            relativePath,
            libraryRoot: file.libraryRoot,
            stats,
            metrics,
            artist: stripFolderMbidSuffix(common?.albumartist || common?.artist || folder.artist),
            album: stripFolderMbidSuffix(common?.album || folder.album),
            title: common?.title?.trim() || titleFromFileName(file.path),
            reason: damageReason ? DAMAGED_FILE_REASON : ROOT_REVIEW_REASON,
        });
        return !alreadyReviewed;
    }, "scan:root-review-file");
}
