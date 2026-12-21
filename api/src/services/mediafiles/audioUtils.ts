import * as mm from 'music-metadata';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'path';
import axios from 'axios';
import { type Readable } from 'stream';
import { Config } from '../config/config.js';
import { execFile, spawn, type ChildProcessByStdio } from 'child_process';
import fs from 'fs';
import pLimit from 'p-limit';
import { withMediaFileLock } from './media-file-lock.js';
import { fsyncDirectory, mediaRewritePath, rewriteMediaCopy, runMediaRewrite } from './media-file-rewrite.js';
import { generateFingerprint } from './fingerprint.js';
import { resolveAcoustIdClientId } from '../config/provider-client-config.js';
import { observedFactsFromFile } from '../providers/audio-facts.js';
import {
    clearMediaTagsWithTagLib,
    readMediaCoverWithTagLib,
    replaceMediaCoverWithTagLib,
    writeMediaTagsWithTagLib,
} from './media-tag-io.js';
const IS_WINDOWS = process.platform === "win32";
const DEFAULT_FFMPEG_BINARY = IS_WINDOWS ? "ffmpeg.exe" : "ffmpeg";
const DEFAULT_FFPROBE_BINARY = IS_WINDOWS ? "ffprobe.exe" : "ffprobe";
const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mkv", ".mov", ".avi", ".ts", ".webm"]);
const VIDEO_THUMBNAIL_EMBED_EXTENSIONS = new Set([".mp4", ".m4v", ".mov"]);
export const AUDIO_COVER_EMBED_EXTENSIONS = new Set([".m4a", ".m4b", ".m4p", ".mp4", ".flac", ".mp3", ".ogg", ".oga", ".opus"]);
const MUTAGEN_MP4_EXTENSIONS = new Set([".m4a", ".m4b", ".m4p", ".mp4", ".m4v"]);
const OGG_COVER_EXTENSIONS = new Set([".ogg", ".oga", ".opus"]);
const XIPH_EXTENSIONS = new Set(['.flac', '.ogg', '.oga', '.opus']);
// TagLib cannot write these, and ffmpeg would store one joined string.
// Leave the file unchanged and report the failure instead of half-tagging.
const UNTAGGABLE_AUDIO_EXTENSIONS = new Set([".wma", ".ape", ".mp2", ".alac"]);
const SPATIAL_AUDIO_EXTENSIONS = new Set([".ec3", ".ac4"]);
const SPATIAL_AUDIO_CODEC_PREFIXES = ["eac3", "ec3", "ac4"];
const FFMPEG_AUDIO_CONTAINER_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".ec3", ".ac4"]);
const MP4_METADATA_REWRITE_EXTENSIONS = new Set([".m4a", ".mp4", ".m4v"]);

function isSpatialAudioCodec(codec: string | null | undefined): boolean {
    const normalizedCodec = String(codec ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "");

    return SPATIAL_AUDIO_CODEC_PREFIXES.some((prefix) => normalizedCodec === prefix || normalizedCodec.startsWith(prefix));
}

function resolveFfmpegBinary(): string {
    const override = process.env.FFMPEG_PATH;
    if (!override) return DEFAULT_FFMPEG_BINARY;
    try {
        const stat = fs.statSync(override);
        if (stat.isDirectory()) {
            return path.join(override, DEFAULT_FFMPEG_BINARY);
        }
    } catch {
        // fall through to using override as-is
    }
    return override;
}

export { resolveFfmpegBinary, resolveFfprobeBinary };

function resolveFfprobeBinary(): string {
    const override = process.env.FFMPEG_PATH;
    if (!override) return DEFAULT_FFPROBE_BINARY;
    try {
        const stat = fs.statSync(override);
        if (stat.isDirectory()) {
            return path.join(override, DEFAULT_FFPROBE_BINARY);
        }
    } catch {
        // fall through to using override as-is
    }

    const parsed = path.parse(override);
    if (/^ffmpeg$/i.test(parsed.name)) {
        return path.join(parsed.dir, `${IS_WINDOWS ? "ffprobe.exe" : "ffprobe"}`);
    }

    return override;
}

export function getMetadataRewriteContainerArgs(filePath: string): string[] {
    const extension = path.extname(filePath).toLowerCase();
    if (!MP4_METADATA_REWRITE_EXTENSIONS.has(extension)) {
        return [];
    }

    return ['-movflags', 'use_metadata_tags', '-f', 'mp4'];
}

export async function readFormatTags(filePath: string): Promise<Record<string, string>> {
    const ffprobeBin = resolveFfprobeBinary();

    return new Promise((resolve) => {
        execFile(
            ffprobeBin,
            ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', filePath],
            { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 },
            (error, stdout) => {
                if (error || !stdout) {
                    resolve({});
                    return;
                }

                try {
                    const parsed = JSON.parse(stdout);
                    const rawTags = parsed?.format?.tags;
                    if (!rawTags || typeof rawTags !== 'object') {
                        resolve({});
                        return;
                    }

                    const tags: Record<string, string> = {};
                    for (const [key, value] of Object.entries(rawTags)) {
                        if (typeof value === 'string' && value.length > 0) {
                            tags[key] = value;
                        }
                    }
                    resolve(tags);
                } catch {
                    resolve({});
                }
            },
        );
    });
}

/**
 * Read a media file's duration (seconds) with ffprobe. Used as a fallback when
 * music-metadata can't parse the container/codec — notably TIDAL Dolby Atmos
 * MP4s (E-AC-3/JOC) — so unmapped-file discovery still gets a duration. Returns
 * null if ffprobe is unavailable (e.g. a bare-metal host without ffmpeg) or the
 * probe fails.
 */
export async function probeMediaDuration(filePath: string): Promise<number | null> {
    const ffprobeBin = resolveFfprobeBinary();

    return new Promise((resolve) => {
        execFile(
            ffprobeBin,
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', filePath],
            { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
            (error, stdout) => {
                if (error || !stdout) {
                    resolve(null);
                    return;
                }
                try {
                    const parsed = JSON.parse(stdout);
                    const duration = Number(parsed?.format?.duration);
                    resolve(Number.isFinite(duration) && duration > 0 ? duration : null);
                } catch {
                    resolve(null);
                }
            },
        );
    });
}

export interface AudioMetrics {
    bitrate?: number;
    sampleRate?: number;
    bitDepth?: number;
    /** Audio stream codec (AAC, Opus, FLAC, …). */
    codec?: string;
    /** Codec profile declared by the probed audio stream, never provider metadata. */
    codecProfile?: string;
    /**
     * Video stream codec when the file has a video track (h264, hevc, av1, …).
     * Kept separate from `codec` so audio tooltips/matching stay accurate.
     * Persisted on TrackFiles.video_codec via the import/organize upsert path.
     */
    videoCodec?: string;
    channels?: number;
    duration?: number;
    width?: number;
    height?: number;
    fingerprint?: string; // Add fingerprint to metrics
}

export function shouldProbeAudioMetrics(
    filePath: string,
    metrics: { sampleRate?: number | null; channels?: number | null; codec?: string | null; duration?: number | null; bitrate?: number | null },
): boolean {
    const extension = path.extname(filePath).toLowerCase();
    const sampleRate = Number(metrics.sampleRate || 0);
    const channels = metrics.channels;

    if (observedFactsFromFile({ codec: metrics.codec }).codec == null) return true;
    if (!(Number(metrics.bitrate) > 0)) return true;
    if (FFMPEG_AUDIO_CONTAINER_EXTENSIONS.has(extension)) {
        return true;
    }
    if (isSpatialAudioCodec(metrics.codec)) {
        return true;
    }
    if (channels == null || channels > 2) {
        return true;
    }
    const normalizedPath = filePath.replace(/\\/g, "/").toLowerCase();
    if (normalizedPath.includes("/spatial-music/") || normalizedPath.includes("/spatial/")) {
        return true;
    }
    // ALAC is always probed: music-metadata reads the MP4 sample entry, which
    // Apple's fragmented hi-res files fill with placeholders (16-bit / 1 Hz for
    // a 24/96 stream). Only the ALAC magic cookie that ffprobe reads is right.
    if (extension === ".m4a") {
        const codecUpper = String(metrics.codec ?? "").toUpperCase();
        if (codecUpper === "ALAC") return true;
        if (codecUpper === "AAC" && channels === 2 && (metrics.duration ?? 0) > 0) {
            return false;
        }
    }
    return sampleRate > 0 && sampleRate < 8_000;
}

export function mergeProbedAudioMetrics(metrics: AudioMetrics, probe: Partial<AudioMetrics>): AudioMetrics {
    return {
        ...metrics,
        ...probe,
        codec: probe.codec || metrics.codec,
        // A successful fresh stream probe replaces any older profile evidence.
        codecProfile: probe.codec ? probe.codecProfile : metrics.codecProfile,
        sampleRate: probe.sampleRate || metrics.sampleRate,
        bitDepth: probe.bitDepth || metrics.bitDepth,
        bitrate: probe.bitrate || metrics.bitrate,
        duration: probe.duration || metrics.duration,
        channels: probe.channels || metrics.channels,
    };
}

/** Probe the first audio stream without parsing tags or cover art again. */
export async function probeAudioStreamMetrics(filePath: string): Promise<Partial<AudioMetrics>> {
    const ffprobeBin = resolveFfprobeBinary();
    return new Promise((resolve) => {
        execFile(
            ffprobeBin,
            [
                '-v', 'error',
                '-select_streams', 'a:0',
                '-show_entries', 'stream=codec_name,profile,sample_rate,channels,bits_per_sample,bits_per_raw_sample,bit_rate,duration:format=duration,bit_rate',
                '-of', 'json',
                filePath,
            ],
            { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
            (error, stdout) => {
                if (error || !stdout) {
                    resolve({});
                    return;
                }

                try {
                    const data = JSON.parse(stdout);
                    const stream = Array.isArray(data?.streams) ? data.streams[0] : null;
                    const rawBitDepth = Number(stream?.bits_per_raw_sample || 0);
                    const sampleBitDepth = Number(stream?.bits_per_sample || 0);
                    const streamBitrate = Number(stream?.bit_rate);
                    const formatBitrate = Number(data?.format?.bit_rate);
                    const bitrate = Number.isFinite(streamBitrate) && streamBitrate > 0
                        ? streamBitrate
                        : Number.isFinite(formatBitrate) && formatBitrate > 0
                            ? formatBitrate
                            : undefined;
                    resolve({
                        codec: stream?.codec_name || undefined,
                        codecProfile: typeof stream?.profile === "string" ? stream.profile : undefined,
                        sampleRate: stream?.sample_rate == null ? undefined : Number(stream.sample_rate),
                        channels: stream?.channels == null ? undefined : Number(stream.channels),
                        bitDepth: rawBitDepth > 0 ? rawBitDepth : sampleBitDepth > 0 ? sampleBitDepth : undefined,
                        bitrate,
                        duration: Number(stream?.duration) > 0 ? Number(stream.duration)
                            : Number(data?.format?.duration) > 0 ? Number(data.format.duration) : undefined,
                    });
                } catch {
                    resolve({});
                }
            },
        );
    });
}

export interface BrowserCompatibleAudioSource {
    fileType?: string | null;
    quality?: string | null;
    codec?: string | null;
    extension?: string | null;
}

export async function calculateFingerprint(filePath: string): Promise<string | null> {
    try {
        const result = await generateFingerprint(filePath);
        return result.fingerprint;
    } catch (error) {
        console.warn(`Failed to calculate fingerprint for ${filePath}:`, error);
        return null;
    }
}

export async function parseAudioFile(filePath: string): Promise<AudioMetrics> {
    try {
        const metadata = await mm.parseFile(filePath);
        const format = metadata.format;
        const metrics: AudioMetrics = {
            bitrate: format.bitrate,
            sampleRate: format.sampleRate,
            bitDepth: format.bitsPerSample,
            codec: format.codec,
            channels: format.numberOfChannels,
            duration: format.duration
        };

        const extension = path.extname(filePath).toLowerCase();
        if (shouldProbeAudioMetrics(filePath, metrics)) {
            Object.assign(metrics, mergeProbedAudioMetrics(metrics, await probeAudioStreamMetrics(filePath)));
        }

        if (!VIDEO_EXTENSIONS.has(extension)) {
            return metrics;
        }

        const ffprobeBin = resolveFfprobeBinary();
        const videoProbe = await new Promise<Partial<AudioMetrics>>((resolve) => {
            execFile(
                ffprobeBin,
                ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', filePath],
                { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
                (error, stdout) => {
                    if (error || !stdout) {
                        resolve({});
                        return;
                    }

                    try {
                        const data = JSON.parse(stdout);
                        const stream = Array.isArray(data?.streams) ? data.streams[0] : null;
                        const videoCodec = typeof stream?.codec_name === "string" && stream.codec_name
                            ? String(stream.codec_name)
                            : undefined;
                        resolve({
                            width: typeof stream?.width === "number" ? stream.width : undefined,
                            height: typeof stream?.height === "number" ? stream.height : undefined,
                            // Keep audio `codec`; surface the video FourCC separately.
                            videoCodec,
                            // Legacy fallback: only fill `codec` from video when no audio codec exists.
                            codec: metrics.codec || videoCodec,
                        });
                    } catch {
                        resolve({});
                    }
                },
            );
        });

        return {
            ...metrics,
            ...videoProbe,
            codec: metrics.codec || videoProbe.codec,
            videoCodec: videoProbe.videoCodec,
        };
    } catch (error) {
        console.warn(`Failed to parse metadata for ${filePath}`, error);
        // Raw Dolby streams can be unsupported by the tag parser yet probeable.
        return probeAudioStreamMetrics(filePath);
    }
}

export function deriveQuality(ext: string, metrics: AudioMetrics): string {
    const extension = ext.replace('.', '').toLowerCase();
    const { sampleRate, bitDepth, bitrate, codec } = metrics;
    const codecName = codec?.toLowerCase() || '';

    const measured = observedFactsFromFile({ codec, codec_profile: metrics.codecProfile, channel_count: metrics.channels });
    if (measured.immersiveFormat === 'dolby-atmos') return 'DOLBY_ATMOS';
    // Ordinary surround cannot satisfy either the stereo or Atmos library.
    if (metrics.channels != null && metrics.channels > 2) return 'UNKNOWN';
    if (codecName && measured.codec == null) return 'UNKNOWN';

    // Lossless formats
    if (measured.lossless === true || (!codecName && ['flac', 'wav', 'alac', 'aif', 'aiff'].includes(extension))) {
        if ((sampleRate && sampleRate > 48000) || (bitDepth && bitDepth > 16)) {
            return 'HIRES_LOSSLESS';
        }
        return 'LOSSLESS';
    }

    // Compressed formats
    if (measured.lossless === false || (!codecName && ['mp3', 'aac', 'ogg', 'opus', 'omm', 'wma', 'mp2', 'm4a'].includes(extension))) {
        const opus = measured.codec === 'opus' || (!codecName && extension === 'opus');
        const lowBitrate = opus ? 128000 : 192000;
        if (bitrate && bitrate < lowBitrate) {
            return 'LOW';
        }
        return 'HIGH';
    }

    // An unrecognised container is not evidence of lossless audio. Claiming
    // LOSSLESS here made the file look like it already met a lossless cutoff,
    // which silently suppressed every allowed upgrade for it. UNKNOWN
    // normalizes to no tier, which ranks below any cutoff and stays upgradable.
    return 'UNKNOWN';
}

export function requiresBrowserCompatibleAudioStream(source: BrowserCompatibleAudioSource): boolean {
    const fileType = String(source.fileType ?? '').trim().toLowerCase();
    if (fileType && fileType !== 'track') {
        return false;
    }

    const quality = String(source.quality ?? '').trim().toUpperCase();
    if (quality === 'DOLBY_ATMOS') {
        return true;
    }

    const codec = String(source.codec ?? '').trim().toLowerCase();
    if (isSpatialAudioCodec(codec)) {
        return true;
    }

    const extension = String(source.extension ?? '').trim().toLowerCase().replace(/^\./, '');
    if (SPATIAL_AUDIO_EXTENSIONS.has(`.${extension}`) || SPATIAL_AUDIO_EXTENSIONS.has(extension)) {
        return true;
    }

    // FLAC, ALAC, WAV and ordinary M4A are served as the file with HTTP Range
    // so playback can start and seek. Only spatial codecs that browsers cannot
    // decode are transcoded.
    return false;
}

export function deriveVideoQuality(metrics: AudioMetrics): string | null {
    const height = metrics.height ?? 0;
    const width = metrics.width ?? 0;

    if (!height && !width) {
        return null;
    }

    // Prefer the longer edge so ultrawide 4K masters (e.g. 3832×1592) count as
    // UHD instead of FHD. Fall back to a 16:9 height estimate when only width
    // is known.
    const effectiveHeight = height > 0 ? height : Math.round(width * 9 / 16);
    const longerEdge = Math.max(width, height, effectiveHeight);
    if (longerEdge >= 2160) return "UHD";
    if (effectiveHeight >= 1080 || width >= 1900) return "FHD";
    if (effectiveHeight >= 720 || width >= 1200) return "HD";
    return "SD";
}

export async function lookupAcoustId(fingerprint: string, duration: number): Promise<string | null> {
    const apiKey = resolveAcoustIdClientId({
        env: process.env,
        appConfig: Config.getAppConfig(),
    });
    if (!apiKey) return null;

    try {
        const url = `https://api.acoustid.org/v2/lookup?client=${apiKey}&meta=recordings&duration=${Math.floor(duration)}&fingerprint=${fingerprint}`;
        const response = await axios.get(url);
        if (response.data && response.data.results && response.data.results.length > 0) {
            return response.data.results[0].id;
        }
    } catch (e) {
        console.warn('AcoustID lookup failed', e);
    }
    return null;
}

export function buildMetadataWriteArgs(
    filePath: string,
    tags: Record<string, string>,
    removeKeys: string[] = [],
    tempPath = filePath + '.tmp' + path.extname(filePath),
    attachedPictureVideoStreamIndexes: number[] = [],
): string[] {
    const removalArgs = Array.from(new Set(removeKeys.map((key) => key.trim()).filter(Boolean)))
        .flatMap((key) => ['-metadata', `${key}=`]);
    const metadataArgs = Object.entries(tags)
        .filter(([, value]) => typeof value === 'string' && value.length > 0)
        .flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
    const attachedPictureArgs = attachedPictureVideoStreamIndexes
        .filter((index) => Number.isInteger(index) && index >= 0)
        .flatMap((index) => [`-disposition:v:${index}`, 'attached_pic']);
    return [
        '-y',
        '-i', filePath,
        // Preserve every stream, including MP4 attached-picture thumbnails.
        // ffmpeg's default stream selection keeps only one video stream and
        // silently discarded the thumbnail when VideoTagService ran afterward.
        '-map', '0',
        '-map_metadata', '0',
        ...removalArgs,
        ...metadataArgs,
        '-c', 'copy',
        ...attachedPictureArgs,
        ...getMetadataRewriteContainerArgs(filePath),
        tempPath
    ];
}

type MetadataWriteOutcome = { success: boolean; error?: string };

function describeMetadataWriteError(error: unknown): string {
    const err = error as { code?: string; stderr?: unknown; message?: string };
    const stderr = Buffer.isBuffer(err?.stderr) ? err.stderr.toString("utf8") : String(err?.stderr || "");
    const detail = stderr.trim() || (error instanceof Error ? error.message : String(error));
    const code = err?.code && !detail.startsWith(`${err.code}:`) && !detail.startsWith(err.code) ? `${err.code}: ` : "";
    return `${code}${detail}`.replace(/\s+/g, " ").trim().slice(0, 500);
}

export async function writeMetadata(filePath: string, tags: Record<string, string>, removeKeys: string[] = []): Promise<boolean> {
    const wrote = await withMediaFileLock(filePath, () => writeMetadataUnlocked(filePath, tags, removeKeys));
    return wrote.success;
}

/** Tags plus front cover in one TagLib rewrite. Returns coverEmbedded=false when
 * the cover still needs the separate embed path (non-TagLib backends). */
export async function writeMetadataWithCover(
    filePath: string, tags: Record<string, string>, removeKeys: string[], coverPath: string | null,
): Promise<{ success: boolean; coverEmbedded: boolean; error?: string }> {
    return withMediaFileLock(filePath, async () => {
        if (coverPath && fs.existsSync(coverPath)) {
            const combined = await writeMediaTagsWithTagLib(filePath, tags, removeKeys, coverPath);
            if (combined.success) return { success: true, coverEmbedded: combined.coverEmbedded === true };
            if (combined.handled && combined.error
                && !MUTAGEN_MP4_EXTENSIONS.has(path.extname(filePath).toLowerCase())
                && !XIPH_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
                return { success: false, coverEmbedded: false, error: combined.error };
            }
        }
        const wrote = await writeMetadataUnlocked(filePath, tags, removeKeys);
        return { success: wrote.success, coverEmbedded: false, error: wrote.error };
    });
}

async function writeMetadataUnlocked(filePath: string, tags: Record<string, string>, removeKeys: string[]): Promise<MetadataWriteOutcome> {
    const extension = path.extname(filePath).toLowerCase();
    if (UNTAGGABLE_AUDIO_EXTENSIONS.has(extension)) {
        return { success: false, error: `Discogenius cannot write Picard multi-value tags for ${extension} files` };
    }
    const tagLibResult = await writeMediaTagsWithTagLib(filePath, tags, removeKeys);
    if (tagLibResult.success) {
        return { success: true };
    }
    const tagLibError = tagLibResult.error || "TagLib write failed";
    if (tagLibResult.handled) {
        console.warn(`[MediaTags] TagLib write failed for ${filePath}: ${tagLibError}`);
        // FFmpeg cannot reproduce every native ID3/Xiph field, including UFID.
        // Keep the original intact when the validated writer rejects a change.
        if (!MUTAGEN_MP4_EXTENSIONS.has(path.extname(filePath).toLowerCase())
            && !XIPH_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
            return { success: false, error: tagLibError };
        }
    }
    if (MUTAGEN_MP4_EXTENSIONS.has(path.extname(filePath).toLowerCase())
        || XIPH_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        const mutagen = await writeMp4MetadataWithMutagen(filePath, tags, removeKeys);
        if (mutagen.success) return { success: true };
        // Keep the TagLib cause. The fallback's own error used to replace it,
        // which hid why the primary writer failed.
        if (!tagLibResult.handled) return { success: false, error: mutagen.error || tagLibError };
        return { success: false, error: `${tagLibError}; Mutagen fallback: ${mutagen.error || "failed"}` };
    }
    const tempPath = mediaRewritePath(filePath);
    const attachedPictures = await getAttachedPictureVideoStreamIndexes(filePath);
    const args = buildMetadataWriteArgs(filePath, tags, removeKeys, tempPath, attachedPictures);

    try {
        await runMediaRewrite({ originalPath: filePath, temporaryPath: tempPath, command: resolveFfmpegBinary(), args });
        return { success: true };
    } catch (error) {
        const reason = describeMetadataWriteError(error);
        console.error(`Media rewrite failed for ${filePath}:`, reason);
        return { success: false, error: tagLibResult.handled ? `${reason}; ${tagLibError}` : reason };
    }
}

/**
 * Strip all metadata tags from an audio file (equivalent of scrubbing all existing tags).
 * Uses ffmpeg with `-map_metadata -1` to remove all existing tags before a clean rewrite.
 */
export async function removeAllTags(filePath: string): Promise<boolean> {
    return withMediaFileLock(filePath, () => removeAllTagsUnlocked(filePath));
}

async function removeAllTagsUnlocked(filePath: string): Promise<boolean> {
    if (UNTAGGABLE_AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return false;
    const tagLibResult = await clearMediaTagsWithTagLib(filePath);
    if (tagLibResult.success) {
        return true;
    }
    if (tagLibResult.handled) {
        console.warn(`[MediaTags] TagLib clear failed for ${filePath}; using compatibility backend: ${tagLibResult.error || "unknown error"}`);
    }
    if (MUTAGEN_MP4_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        return (await runMutagenBridge(['clear', filePath], filePath)).ok;
    }
    const tempPath = mediaRewritePath(filePath);
    const attachedPictures = await getAttachedPictureVideoStreamIndexes(filePath);
    const dispositionArgs = attachedPictures.flatMap((index) => [`-disposition:v:${index}`, 'attached_pic']);
    const args = [
        '-y', '-i', filePath, '-map', '0', '-map_metadata', '-1', '-c', 'copy',
        ...dispositionArgs,
        ...getMetadataRewriteContainerArgs(filePath),
        tempPath,
    ];

    try {
        await runMediaRewrite({ originalPath: filePath, temporaryPath: tempPath, command: resolveFfmpegBinary(), args });
        return true;
    } catch (error) {
        console.error(`Media rewrite failed for ${filePath}:`, error);
        return false;
    }
}

export async function hasEmbeddedVideoThumbnail(filePath: string): Promise<boolean> {
    const extension = path.extname(filePath).toLowerCase();
    if (!VIDEO_THUMBNAIL_EMBED_EXTENSIONS.has(extension)) {
        return false;
    }

    return (await getAttachedPictureVideoStreamIndexes(filePath)).length > 0;
}

async function getAttachedPictureVideoStreamIndexes(filePath: string): Promise<number[]> {
    return new Promise((resolve) => {
        const ffprobeBin = resolveFfprobeBinary();
        execFile(
            ffprobeBin,
            getVideoThumbnailProbeArgs(filePath),
            { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
            (error, stdout) => {
                if (error || !stdout) {
                    resolve([]);
                    return;
                }

                try {
                    const data = JSON.parse(stdout);
                    const streams: Array<{ disposition?: { attached_pic?: number } }> = Array.isArray(data?.streams)
                        ? data.streams
                        : [];
                    resolve(streams.reduce((indexes: number[], stream, videoStreamIndex: number) => {
                        if (stream?.disposition?.attached_pic === 1) {
                            indexes.push(videoStreamIndex);
                        }
                        return indexes;
                    }, []));
                } catch {
                    resolve([]);
                }
            },
        );
    });
}

export function getVideoThumbnailProbeArgs(filePath: string): string[] {
    return ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream_disposition=attached_pic', '-of', 'json', filePath];
}

function resolveMutagenBridge(): { python: string; script: string } | null {
    const scriptCandidates = [
        path.resolve(process.cwd(), 'src/services/mediafiles/mutagen-cover-bridge.py'),
        path.resolve(process.cwd(), 'api/src/services/mediafiles/mutagen-cover-bridge.py'),
    ];
    const script = scriptCandidates.find((candidate) => fs.existsSync(candidate));
    if (!script) return null;

    const configuredPython = String(process.env.DISCOGENIUS_MEDIA_TAGS_PYTHON || '').trim();
    const bundledPython = '/usr/local/bin/python3';
    const python = configuredPython
        || (fs.existsSync(bundledPython) ? bundledPython : (IS_WINDOWS ? 'python.exe' : 'python3'));
    return { python, script };
}

async function runMutagenBridge(args: string[], targetPath: string): Promise<{ ok: boolean; error?: string }> {
    const bridge = resolveMutagenBridge();
    if (!bridge) return { ok: false, error: "Mutagen bridge is not available" };
    if (args[1] !== targetPath) throw new Error('Mutagen target must be the media argument');
    let failure: string | undefined;
    try {
        const ok = await rewriteMediaCopy(targetPath, workingPath => new Promise<boolean>((resolve) => {
            execFile(
                bridge.python,
                [bridge.script, args[0]!, workingPath, ...args.slice(2)],
                { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 30_000, killSignal: 'SIGKILL' },
                (error, _stdout, stderr) => {
                    if (error) {
                        failure = String(stderr || error.message).trim() || "Mutagen update failed";
                        console.warn(`[MediaTags] Mutagen update failed for ${targetPath}: ${failure}`);
                        resolve(false);
                        return;
                    }
                    resolve(true);
                },
            );
        }));
        return ok ? { ok: true } : { ok: false, error: failure || "Mutagen update failed" };
    } catch (error) {
        const reason = describeMetadataWriteError(error);
        console.warn(`[MediaTags] Mutagen replacement failed for ${targetPath}: ${reason}`);
        return { ok: false, error: reason };
    }
}

async function writeMp4MetadataWithMutagen(
    filePath: string,
    tags: Record<string, string>,
    removeKeys: string[],
): Promise<MetadataWriteOutcome> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discogenius-mp4-tags-'));
    const payloadPath = path.join(tempDir, 'tags.json');
    try {
        fs.writeFileSync(payloadPath, JSON.stringify({ tags, removeKeys }), 'utf-8');
        const wrote = await runMutagenBridge(['metadata', filePath, payloadPath], filePath);
        return { success: wrote.ok, error: wrote.error };
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

/**
 * Replace embedded audio artwork in place while preserving every existing tag.
 * Mutagen is used because ffmpeg's MP4 `use_metadata_tags` mode cannot retain
 * both MusicBrainz mdta atoms and a `covr` attached-picture atom.
 */
// Embedded copies are disposable derivatives; the original sidecar is archival.
// Stay well below FLAC's 24-bit block limit and avoid oversized ID3/covr/Xiph art.
export const EMBEDDED_AUDIO_COVER_MAX_BYTES = 2 * 1024 * 1024;
const embeddedCoverEncoder = pLimit(1);
export async function prepareEmbeddedAudioCover(filePath: string, coverPath: string,
    temporaryDirectories: string[],
    maxResolution: 'origin' | number = Config.getMetadataConfig().album_cover_resolution,
): Promise<string> {
    // Dimensions live in the image header. Do not retain a 70 MB original in
    // Node for every album awaiting its turn in the native encoder.
    const bytes = fs.statSync(coverPath).size;
    const header = Buffer.alloc(Math.min(bytes, 1024 * 1024));
    const fd = fs.openSync(coverPath, 'r');
    try { fs.readSync(fd, header, 0, header.length, 0); }
    finally { fs.closeSync(fd); }
    const dimensions = readImageDimensionsFromBuffer(header);
    if (!dimensions) throw new Error('Embedded cover must be a readable JPEG or PNG');
    if (maxResolution !== 'origin' && (!Number.isFinite(maxResolution) || maxResolution <= 0)) {
        throw new Error('Embedded cover resolution must be a positive number or origin');
    }
    const longest = Math.max(dimensions.width, dimensions.height);
    let scale = maxResolution === 'origin' ? 1 : Math.min(1, maxResolution / longest);
    const isJpeg = header[0] === 0xff && header[1] === 0xd8;
    if (isJpeg && scale === 1 && bytes <= EMBEDDED_AUDIO_COVER_MAX_BYTES) return coverPath;
    return embeddedCoverEncoder(async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discogenius-embedded-cover-'));
    temporaryDirectories.push(directory);
    const output = path.join(directory, 'cover.jpg');
    // Prefer high JPEG quality. Reduce dimensions only if moderate compression
    // cannot meet the byte budget, including when the user selected origin.
    for (let attempt = 0; attempt < 8; attempt++, scale *= 0.75) {
      const width = Math.max(1, Math.floor(dimensions.width * scale));
      const height = Math.max(1, Math.floor(dimensions.height * scale));
      for (const quality of [2, 4, 6]) {
        await new Promise<void>((resolve, reject) => execFile(resolveFfmpegBinary(),
            ['-v', 'error', '-y', '-i', coverPath, '-vf', `scale=${width}:${height}:flags=lanczos`,
                '-frames:v', '1', '-c:v', 'mjpeg', '-map_metadata', '-1',
                '-q:v', String(quality), '-pix_fmt', 'yuvj444p', '-threads', '1', output],
            { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 },
            error => error ? reject(error) : resolve()));
        const encoded = fs.readFileSync(output);
        const actual = readImageDimensionsFromBuffer(encoded);
        if (actual?.width !== width || actual?.height !== height) throw new Error('Embedded cover encoding produced unexpected dimensions');
        if (encoded.length <= EMBEDDED_AUDIO_COVER_MAX_BYTES) return output;
      }
    }
    throw new Error(`Embedded cover exceeds the ${EMBEDDED_AUDIO_COVER_MAX_BYTES}-byte safety limit`);
    });
}

export async function embedAudioCover(filePath: string, coverPath: string): Promise<boolean> {
    return withMediaFileLock(filePath, () => embedAudioCoverUnlocked(filePath, coverPath));
}

async function embedAudioCoverUnlocked(filePath: string, coverPath: string): Promise<boolean> {
    const directories: string[] = [];
    try {
        if (!fs.existsSync(coverPath)) return false;
        return await embedPreparedAudioCover(filePath, await prepareEmbeddedAudioCover(filePath, coverPath, directories));
    } finally {
        for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
    }
}

async function embedPreparedAudioCover(filePath: string, coverPath: string): Promise<boolean> {
    const extension = path.extname(filePath).toLowerCase();
    if (!AUDIO_COVER_EMBED_EXTENSIONS.has(extension) || !fs.existsSync(filePath) || !fs.existsSync(coverPath)) {
        return false;
    }

    const tagLibResult = await replaceMediaCoverWithTagLib(filePath, coverPath);
    if (tagLibResult.success && (await compareEmbeddedAudioCover(filePath, coverPath)).matches) {
        return true;
    }
    if (tagLibResult.handled) {
        const reason = tagLibResult.success
            ? "the stored cover differs from the requested image"
            : tagLibResult.error || "unknown error";
        console.warn(`[MediaTags] TagLib cover write failed for ${filePath}; using compatibility backend: ${reason}`);
    }
    if (!(await runMutagenBridge(['cover', filePath, coverPath], filePath)).ok) return false;
    return (await compareEmbeddedAudioCover(filePath, coverPath)).matches;
}

/**
 * Read the raw bytes of the cover art stored in an MP4/M4A container's `covr`
 * atom (moov→udta→meta→ilst→covr→data), straight from the box tree. This mirrors
 * how TagLib reads Atmos/spatial MP4 files: the picture lives in a container-level
 * atom, so the exotic EC-3/AC-4 audio codec is irrelevant (and is exactly why
 * music-metadata, which parses the audio stream, misses these covers). Returns
 * null when there is no covr atom or the file cannot be parsed.
 */
function readMp4CoverAtomBytes(filePath: string): Buffer | null {
    let fd: number | null = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const stat = fs.fstatSync(fd);
        const header = Buffer.alloc(16);

        const readAtomHeader = (position: number, rangeEnd: number): { size: number; type: string; headerSize: number } | null => {
            if (position + 8 > rangeEnd) return null;
            const read = fs.readSync(fd!, header, 0, 16, position);
            if (read < 8) return null;
            let size = header.readUInt32BE(0);
            const type = header.toString('latin1', 4, 8);
            let headerSize = 8;
            if (size === 1) {
                if (read < 16) return null;
                size = Number(header.readBigUInt64BE(8));
                headerSize = 16;
            } else if (size === 0) {
                size = rangeEnd - position;
            }
            if (!Number.isFinite(size) || size < headerSize || position + size > rangeEnd) return null;
            return { size, type, headerSize };
        };

        // Descend only the atoms on the path to covr; never blindly read a `data`
        // atom unless its parent is `covr` (every ilst tag entry has its own data).
        const NAVIGABLE = new Set(['moov', 'udta', 'meta', 'ilst']);
        let cover: Buffer | null = null;

        const walk = (start: number, end: number, insideCovr: boolean): void => {
            let position = start;
            while (position + 8 <= end && !cover) {
                const atom = readAtomHeader(position, end);
                if (!atom) break;
                const payloadStart = position + atom.headerSize + (atom.type === 'meta' ? 4 : 0);
                const payloadEnd = position + atom.size;
                if (atom.type === 'data' && insideCovr) {
                    // `data` atom: 4 bytes version+type, 4 bytes locale, then payload.
                    const dataStart = position + atom.headerSize + 8;
                    const length = payloadEnd - dataStart;
                    if (length > 0 && length <= 32 * 1024 * 1024) {
                        const buffer = Buffer.alloc(length);
                        fs.readSync(fd!, buffer, 0, length, dataStart);
                        cover = buffer;
                    }
                } else if (atom.type === 'covr') {
                    walk(payloadStart, payloadEnd, true);
                } else if (NAVIGABLE.has(atom.type)) {
                    walk(payloadStart, payloadEnd, false);
                }
                position += atom.size;
            }
        };

        walk(0, stat.size, false);
        return cover;
    } catch {
        return null;
    } finally {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
        }
    }
}

/**
 * Bytes of the picture currently embedded in an audio file, or null when there
 * is none. No subprocess: MP4/M4A covers come from the container's covr atom
 * (codec-independent), Ogg from TagLib, and other formats from music-metadata.
 *
 * `preread` lets a caller that already parsed the file hand over the picture it
 * found so we don't re-read non-Ogg files: pass the Buffer when present, `null` when the parse
 * found none (skips a redundant re-parse), or omit it entirely for a
 * self-contained read (the apply/backfill paths).
 */
async function readEmbeddedAudioCoverBytes(filePath: string, preread?: Buffer | Uint8Array | null): Promise<Buffer | null> {
    if (!fs.existsSync(filePath)) {
        return null;
    }
    const extension = path.extname(filePath).toLowerCase();
    // music-metadata truncates pictures whose comment packet spans Ogg pages.
    // This also affects a caller's preread buffer, so use the container reader
    // for Ogg even when the caller already supplied a parsed picture.
    if (OGG_COVER_EXTENSIONS.has(extension)) {
        return readMediaCoverWithTagLib(filePath);
    }
    if (preread && preread.length > 0) {
        return Buffer.isBuffer(preread) ? preread : Buffer.from(preread);
    }

    if (MUTAGEN_MP4_EXTENSIONS.has(extension)) {
        const covr = readMp4CoverAtomBytes(filePath);
        if (covr && covr.length > 0) {
            return covr;
        }
    }

    // No caller-supplied picture (preread === undefined) → parse once ourselves.
    // A caller that passed `null` already told us its parse found no picture, so
    // for non-MP4 files there is nothing more to read.
    if (preread === undefined) {
        try {
            const metadata = await mm.parseFile(filePath, { skipCovers: false, duration: false });
            const picture = metadata.common?.picture?.[0]?.data;
            if (picture && picture.length > 0) {
                return Buffer.isBuffer(picture) ? picture : Buffer.from(picture);
            }
        } catch {
            // Unreadable audio stream (e.g. some Atmos MP4s) → treat as no cover;
            // the covr-atom path above already handled MP4 containers.
        }
    }
    return null;
}

export type CoverImageInfo = {
    /** Pixel width, when readable from the JPEG/PNG header. */
    width: number | null;
    /** Pixel height, when readable from the JPEG/PNG header. */
    height: number | null;
    /** Encoded byte size. */
    bytes: number;
};

export type EmbeddedCoverComparison = {
    /** True when the embedded cover is byte-identical to coverPath. */
    matches: boolean;
    /** The cover currently embedded in the file, or null when there is none. */
    current: CoverImageInfo | null;
    /** The target cover at coverPath, or null when it is unreadable/unsupported. */
    target: CoverImageInfo | null;
};

/** Read pixel dimensions straight from a JPEG or PNG header buffer (no decode,
 * no ffprobe round-trip). Returns null when the format is unrecognised. */
export function readImageDimensionsFromBuffer(buffer: Buffer): { width: number; height: number } | null {
    if (buffer.length < 24) return null;

    // PNG: 8-byte signature, then IHDR (width @ 16, height @ 20), big-endian.
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }

    // JPEG: walk marker segments to the Start-Of-Frame that carries dimensions.
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < buffer.length) {
            if (buffer[offset] !== 0xff) { offset += 1; continue; }
            const marker = buffer[offset + 1];
            // SOF0-SOF15 carry frame dimensions; C4/C8/CC are not frame headers.
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
            }
            if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
                offset += 2;
                continue;
            }
            const segmentLength = buffer.readUInt16BE(offset + 2);
            if (segmentLength < 2) return null;
            offset += 2 + segmentLength;
        }
    }

    return null;
}

function describeCoverBuffer(buffer: Buffer): CoverImageInfo {
    const dimensions = readImageDimensionsFromBuffer(buffer);
    return {
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
        bytes: buffer.length,
    };
}

/**
 * Single source of truth for the retag cover comparison: reads the currently
 * embedded cover (covr atom for MP4, TagLib for Ogg, music-metadata otherwise — no subprocess),
 * compares it byte-for-byte with coverPath, and returns pixel size + byte size
 * for both so the preview can show a real diff. The apply path consumes only
 * `.matches`; the preview also surfaces `.current` / `.target`.
 *
 * `currentCover` lets a caller that already parsed the file pass the embedded
 * picture it found (Buffer, or `null` when its parse found none) to avoid a
 * re-read; omit it for a self-contained comparison.
 */
export async function compareEmbeddedAudioCover(
    filePath: string,
    coverPath: string,
    currentCover?: Buffer | Uint8Array | null,
): Promise<EmbeddedCoverComparison> {
    const extension = path.extname(filePath).toLowerCase();
    if (!AUDIO_COVER_EMBED_EXTENSIONS.has(extension) || !fs.existsSync(coverPath)) {
        return { matches: false, current: null, target: null };
    }
    const directories: string[] = [];
    try {
        const prepared = await prepareEmbeddedAudioCover(filePath, coverPath, directories);
        if (prepared !== coverPath) return await compareEmbeddedAudioCover(filePath, prepared, currentCover);
    } finally {
        for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
    }

    const currentBytes = await readEmbeddedAudioCoverBytes(filePath, currentCover);
    let targetBytes: Buffer | null = null;
    try {
        targetBytes = fs.readFileSync(coverPath);
    } catch {
        targetBytes = null;
    }

    const current = currentBytes && currentBytes.length > 0 ? describeCoverBuffer(currentBytes) : null;
    const target = targetBytes && targetBytes.length > 0 ? describeCoverBuffer(targetBytes) : null;

    const hash = (buffer: Buffer): string => crypto.createHash('sha256').update(buffer).digest('hex');
    const matches = Boolean(currentBytes && targetBytes && hash(currentBytes) === hash(targetBytes));

    return { matches, current, target };
}

export async function embedVideoThumbnail(videoPath: string, thumbnailPath: string): Promise<boolean> {
    const extension = path.extname(videoPath).toLowerCase();
    if (!VIDEO_THUMBNAIL_EMBED_EXTENSIONS.has(extension)) {
        return false;
    }

    if (!fs.existsSync(videoPath) || !fs.existsSync(thumbnailPath)) {
        return false;
    }

    if (await hasEmbeddedVideoThumbnail(videoPath)) {
        return true;
    }

    const tempPath = mediaRewritePath(videoPath);
    const args = [
        '-y',
        '-i', videoPath,
        '-i', thumbnailPath,
        '-map', '0',
        '-map', '1:v:0',
        '-map_metadata', '0',
        '-c', 'copy',
        '-c:v:1', 'mjpeg',
        '-disposition:v:1', 'attached_pic',
        tempPath,
    ];

    try {
        await runMediaRewrite({ originalPath: videoPath, temporaryPath: tempPath, command: resolveFfmpegBinary(), args });
        return true;
    } catch (error) {
        console.error(`Media rewrite failed for ${videoPath}:`, error);
        return false;
    }
}

export interface VideoTagSet {
    title?: string;
    artist?: string[];
    album_artist?: string;
    album?: string;
    date?: string;
    comment?: string;
    copyright?: string;
}

export async function writeVideoTags(filePath: string, tags: VideoTagSet): Promise<void> {
    const extension = path.extname(filePath).toLowerCase();
    if (![".mp4", ".m4v", ".mov"].includes(extension)) {
        console.warn(`[writeVideoTags] Unsupported extension "${extension}" for ${filePath}; skipping.`);
        return;
    }

    const ffmpegTags: Record<string, string> = {};
    if (tags.title) ffmpegTags["title"] = tags.title;
    if (tags.artist?.length) ffmpegTags["artist"] = tags.artist.join(", ");
    if (tags.album_artist) ffmpegTags["album_artist"] = tags.album_artist;
    if (tags.album) ffmpegTags["album"] = tags.album;
    if (tags.date) ffmpegTags["date"] = tags.date;
    if (tags.comment) ffmpegTags["comment"] = tags.comment;
    if (tags.copyright) ffmpegTags["copyright"] = tags.copyright;

    if (Object.keys(ffmpegTags).length === 0) {
        return;
    }

    const success = await writeMetadata(filePath, ffmpegTags);
    if (!success) {
        throw new Error(`writeMetadata failed for ${filePath}`);
    }
}

function probeFirstAudioCodec(filePath: string): Promise<string | null> {
    return new Promise((resolve) => {
        const ffprobeBin = resolveFfprobeBinary();
        execFile(
            ffprobeBin,
            ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', filePath],
            { windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 },
            (error, stdout) => {
                if (error) {
                    resolve(null);
                    return;
                }
                const codec = String(stdout || '').trim().toLowerCase();
                resolve(codec || null);
            },
        );
    });
}

export async function convertToMp4(inputPath: string, outputPath: string, timeoutMs = 10 * 60_000): Promise<boolean> {
    const destDir = path.dirname(outputPath);
    fs.mkdirSync(destDir, { recursive: true });
    const tempPath = mediaRewritePath(outputPath, 'rewrite');
    const audioCodec = await probeFirstAudioCodec(inputPath);
    const args = [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-i', inputPath,
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-map_metadata', '0',
        '-c:v', 'copy',
        ...(audioCodec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
        '-movflags', '+faststart',
        tempPath,
    ];

    try {
        await new Promise<void>((resolve, reject) => {
            const child = spawn(resolveFfmpegBinary(), args, {
                stdio: ['ignore', 'ignore', 'pipe'],
                windowsHide: true,
            });
            let stderr = '';
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                child.kill('SIGKILL');
            }, timeoutMs);
            timer.unref?.();
            child.stderr.on('data', (chunk) => {
                stderr = `${stderr}${String(chunk)}`.slice(-8_192);
            });
            child.once('error', (err) => {
                clearTimeout(timer);
                reject(err);
            });
            child.once('close', (code, signal) => {
                clearTimeout(timer);
                if (timedOut) {
                    reject(new Error(`MP4 conversion timed out after ${timeoutMs}ms`));
                } else if (code !== 0) {
                    reject(new Error(stderr.trim() || `ffmpeg exited with code ${signal ?? code}`));
                } else {
                    resolve();
                }
            });
        });

        const stat = fs.statSync(tempPath);
        if (!stat.isFile() || stat.size === 0) {
            throw new Error(`MP4 conversion produced empty output for ${inputPath}`);
        }
        const fd = fs.openSync(tempPath, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tempPath, outputPath);
        fsyncDirectory(destDir);
        return true;
    } catch (error) {
        console.error(`MP4 Conversion failed for ${inputPath}:`, error);
        return false;
    } finally {
        fs.rmSync(tempPath, { force: true });
    }
}

export function spawnBrowserCompatibleAudioTranscode(
    inputPath: string,
    options: { bitrate?: string } = {},
): ChildProcessByStdio<null, Readable, Readable> {
    const ffmpegBin = resolveFfmpegBinary();
    const args = [
        '-v', 'error',
        '-i', inputPath,
        '-map_metadata', '0',
        '-vn',
        '-c:a', 'aac',
        '-b:a', options.bitrate || '256k',
        '-ac', '2',
        '-movflags', 'frag_keyframe+empty_moov',
        '-f', 'mp4',
        'pipe:1',
    ];

    return spawn(ffmpegBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
}
