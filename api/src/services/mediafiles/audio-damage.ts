import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { probeAudioStreamMetrics, resolveFfmpegBinary, resolveFfprobeBinary } from "./audioUtils.js";
import { mediaRewritePath, TRANSCODE_TIMEOUT_MS } from "./media-file-rewrite.js";

/** Shown in Unmapped. */
export const DAMAGED_FILE_REASON = "This file is damaged and cannot be played";

/**
 * Why the audio cannot be played from start to end, or null. Duration and size
 * come from the header, so they look right for a file that was cut off; only
 * decoding it shows the damage. An MP3 player skips bytes that are not audio,
 * and older files often hold some, so in an MP3 those are not damage.
 */
export async function findAudioDamage(filePath: string): Promise<string | null> {
  const extension = path.extname(filePath).toLowerCase();
  const decoded = await new Promise<{ damage: string | null; seconds?: number }>((resolve) => {
    execFile(
      resolveFfmpegBinary(),
      [
        "-nostdin", "-hide_banner", "-v", "error", ...(extension === ".mp3" ? [] : ["-xerror"]),
        "-i", filePath, "-map", "0:a:0", "-progress", "pipe:1", "-f", "null", "-",
      ],
      { windowsHide: true, timeout: TRANSCODE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ damage: null, seconds: Number(stdout.match(/^out_time_us=(\d+)/gmu)?.at(-1)?.split("=")[1]) / 1e6 });
        // No ffmpeg, a timeout or a file that is gone says nothing about damage.
        if (typeof error.code !== "number" || !fs.existsSync(filePath)) return resolve({ damage: null });
        resolve({ damage: stderr.trim().split("\n")[0].replace(/^\[[^\]]*\]\s*/, "") || `decoder stopped with code ${error.code}` });
      },
    );
  });
  // A FLAC that was cut off between two frames decodes without an error. It lists its exact length; an MP3 or AAC file
  // may hold an estimate.
  if (decoded.damage || extension !== ".flac" || !decoded.seconds) return decoded.damage;
  const { duration } = await probeAudioStreamMetrics(filePath);
  return duration && decoded.seconds < duration - 1
    ? `stops after ${Math.round(decoded.seconds)} of ${Math.round(duration)} seconds`
    : null;
}

/**
 * Apple serves some ALAC packets without their end marker. Its own players do
 * not mind, but ffmpeg (so Plex, Jellyfin and our conversions) skips the whole
 * packet: 0.1 second of music each. `alacfix` puts the markers back; no sample
 * changes. False when the tool is not installed or cannot read the file.
 */
export function repairAlacPackets(inputPath: string, outputPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(process.env.ALACFIX_PATH || "alacfix", ["-f", inputPath, outputPath], { windowsHide: true, timeout: TRANSCODE_TIMEOUT_MS },
      (error) => resolve(!error && fs.existsSync(outputPath)));
  });
}

/**
 * Call before a file becomes part of the library. Repairs what can be repaired
 * and returns why the file stays unusable, or null when it plays to the end.
 */
export async function ensurePlayableAudio(filePath: string): Promise<string | null> {
  try {
    if (fs.statSync(filePath).size === 0) return "file is empty (0 bytes)";
  } catch {
    return null;
  }
  const damage = await findAudioDamage(filePath);
  if (!damage || path.extname(filePath).toLowerCase() !== ".m4a") return damage;
  const repairedPath = mediaRewritePath(filePath);
  try {
    if (!await repairAlacPackets(filePath, repairedPath)) return damage;
    const remaining = await findAudioDamage(repairedPath);
    if (!remaining) fs.renameSync(repairedPath, filePath);
    return remaining;
  } finally {
    fs.rmSync(repairedPath, { force: true });
  }
}

/**
 * Why the audio cannot be the song its source lists, or null. Some services
 * hold another recording, a clip or a part of the song under an id. Fades and
 * silence differ a few seconds between copies; a file as long as MusicBrainz
 * says is right whatever the source claims.
 */
export function describeOtherLength(seconds: {
  file: number | null | undefined;
  source: number | null | undefined;
  track: number | null | undefined;
}): string | null {
  const file = Number(seconds.file);
  const source = Number(seconds.source);
  const track = Number(seconds.track);
  const differs = (listed: number) => Math.abs(file - listed) > Math.max(10, listed * 0.05);
  if (!(file > 0) || !(source > 0) || !differs(source) || (track > 0 && !differs(track))) return null;
  return `Other music: the file lasts ${Math.round(file)} s, the song ${Math.round(source)} s`;
}

/**
 * Whether a file in the library is long enough to be its track. Follows the
 * import: what it lets in must satisfy the track afterwards, or the same song
 * is downloaded again and again.
 */
export function hasTrackLength(seconds: {
  file: number;
  track: number | null;
  source: number | null;
  /** False when the file's source no longer matches this recording. */
  sourceAccepted: boolean;
}): boolean {
  const { file, track, source, sourceAccepted } = seconds;
  if (!track || Math.abs(file - track) <= Math.max(5, track * 0.02)) return true;
  return sourceAccepted && describeOtherLength({ file, source: source ?? track, track }) === null;
}

/**
 * Container and stream sanity check for downloaded videos before import.
 * Returns why the video cannot be imported, or null when a video stream and
 * positive duration are readable (or when ffprobe is unavailable).
 */
export function findVideoDamage(filePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      resolveFfprobeBinary(),
      [
        "-v", "error",
        "-show_entries", "stream=codec_type,duration:format=duration",
        "-of", "json",
        filePath,
      ],
      { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // No ffprobe, timeout, or vanished file says nothing about container damage.
          if (typeof error.code !== "number" || !fs.existsSync(filePath)) return resolve(null);
          return resolve(stderr.trim().split("\n")[0].replace(/^\[[^\]]*\]\s*/, "") || `ffprobe exited with code ${error.code}`);
        }
        try {
          const parsed = JSON.parse(stdout || "{}") as {
            streams?: Array<{ codec_type?: unknown; duration?: unknown }>;
            format?: { duration?: unknown };
          };
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const videoStreams = streams.filter((stream) => stream?.codec_type === "video");
          if (videoStreams.length === 0) return resolve("missing video stream");
          const formatDuration = Number(parsed.format?.duration);
          const hasPositiveStreamDuration = videoStreams.some((stream) => {
            const value = Number(stream.duration);
            return Number.isFinite(value) && value > 0;
          });
          if (!(Number.isFinite(formatDuration) && formatDuration > 0) && !hasPositiveStreamDuration) {
            return resolve("missing or zero duration");
          }
          return resolve(null);
        } catch {
          return resolve("unreadable container metadata");
        }
      },
    );
  });
}
