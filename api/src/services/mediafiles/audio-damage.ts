import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveFfmpegBinary } from "./audioUtils.js";
import { mediaRewritePath, TRANSCODE_TIMEOUT_MS } from "./media-file-rewrite.js";

/** Shown in Unmapped. */
export const DAMAGED_FILE_REASON = "This file is damaged and cannot be played";

/**
 * Why the audio cannot be played from start to end, or null. Duration and size
 * come from the header, so they look right for a file that was cut off; only
 * decoding it shows the damage. An MP3 player skips bytes that are not audio,
 * and older files often hold some, so in an MP3 those are not damage.
 */
export function findAudioDamage(filePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const stopAtFirstError = path.extname(filePath).toLowerCase() === ".mp3" ? [] : ["-xerror"];
    execFile(
      resolveFfmpegBinary(),
      ["-nostdin", "-hide_banner", "-v", "error", ...stopAtFirstError, "-i", filePath, "-map", "0:a:0", "-f", "null", "-"],
      { windowsHide: true, timeout: TRANSCODE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        // No ffmpeg, a timeout or a file that is gone says nothing about damage.
        if (typeof error?.code !== "number" || !fs.existsSync(filePath)) return resolve(null);
        resolve(stderr.trim().split("\n")[0].replace(/^\[[^\]]*\]\s*/, "") || `decoder stopped with code ${error.code}`);
      },
    );
  });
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
