import fs from "fs";
import path from "path";
import { db, withSqliteWriteGate } from "../../database.js";
import type { ImportCandidate } from "./import-service.js";
import { getUnmappedMediaMetrics } from "../music/library-media-metrics.js";
import {
    mergeProbedAudioMetrics,
    probeAudioStreamMetrics,
    shouldProbeAudioMetrics,
} from "./audioUtils.js";
import { stripFolderMbidSuffix } from "./folder-auto-import-plan.js";

export async function persistRootReviewCandidates(candidates: ImportCandidate[]) {
    if (candidates.length === 0) {
        return 0;
    }
    let added = 0;
    const existingReview = db.prepare("SELECT 1 FROM UnmappedFiles WHERE file_path = ?");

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

    for (const candidate of candidates) {
        for (const file of candidate.group.files) {
            if (owned(file.path)) {
                continue;
            }
            let stats: fs.Stats | null = null;
            try {
                stats = fs.statSync(file.path);
            } catch {
                continue;
            }

            let metrics = getUnmappedMediaMetrics(file.metadata?.format, file.extension);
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
                }, file.extension);
            }

            // Native probes and filesystem reads happen before admission. Check
            // ownership again under the gate: an import may have finished while
            // those reads were in flight. Preserve an existing ignore decision.
            await withSqliteWriteGate(() => {
            if (owned(file.path)) return;
            const alreadyReviewed = Boolean(existingReview.get(file.path));
            upsertUnmappedFile.run(
                file.path,
                path.relative(candidate.group.rootPath, file.path),
                candidate.group.libraryRoot,
                file.name,
                file.extension.replace(".", ""),
                stats.size,
                stats.mtimeMs,
                metrics.duration,
                metrics.bitrate,
                metrics.sampleRate,
                metrics.bitDepth,
                metrics.channels,
                metrics.codec,
                stripFolderMbidSuffix(candidate.group.commonTags.artist || file.metadata?.common?.artist || file.metadata?.common?.albumartist || null),
                stripFolderMbidSuffix(candidate.group.commonTags.album || file.metadata?.common?.album || null),
                file.metadata?.common?.title || path.parse(file.name).name,
                metrics.audioQuality,
                candidate.matches[0]?.rejections?.join("; ") || "Manual review required after root folder scan",
            );
            if (!alreadyReviewed) added++;
            }, "scan:root-review-file");
        }
    }
    return added;
}
