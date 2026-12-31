import fs from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "../../mediafiles/media-file-rewrite.js";
import { readMediaMetadata } from "../../mediafiles/media-metadata.js";
import { syncTextToLrc } from "../../mediafiles/media-tag-io.js";
import {
  classifyLyricsForSidecar,
  findAdjacentLyricSidecar,
  LYRIC_SIDECAR_EXTENSIONS,
  lyricSidecarPath,
  type ClassifiedLyrics,
  type ExistingLyricSidecar,
} from "./lyric-sidecar.js";

/** The lyrics tag inside the audio file. Synchronized (ID3 SYLT or LRC text) wins over plain. */
export async function readEmbeddedLyrics(mediaPath: string): Promise<ClassifiedLyrics | null> {
  let entries: Array<{ text?: string; syncText?: Array<{ text?: string; timestamp?: number }>; timeStampFormat?: number }>;
  try {
    entries = (await readMediaMetadata(mediaPath, { duration: false, skipCovers: true })).common.lyrics ?? [];
  } catch {
    return null;
  }
  const candidates = entries.map((entry) => classifyLyricsForSidecar(
    entry.syncText?.length && entry.timeStampFormat === 2
      ? { subtitles: syncTextToLrc(entry.syncText), text: entry.text }
      : { text: entry.text },
  )).filter((entry): entry is ClassifiedLyrics => entry != null);
  return candidates.find((entry) => entry.synchronized) ?? candidates[0] ?? null;
}

/** The lyrics on disk for a file, to show them: synchronized ones first, then the sidecar. */
export async function readFileLyrics(mediaPath: string): Promise<ClassifiedLyrics | null> {
  const sidecar = findAdjacentLyricSidecar(mediaPath);
  if (sidecar?.synchronized) return sidecar;
  const embedded = await readEmbeddedLyrics(mediaPath);
  return embedded?.synchronized ? embedded : sidecar ?? embedded;
}

export type FileLyrics = {
  /** The lyrics this file should carry, or null when no source has any. */
  lyrics: ClassifiedLyrics | null;
  sidecar: ExistingLyricSidecar | null;
  embedded: ClassifiedLyrics | null;
};

/**
 * One answer for "what are this track's lyrics": a synchronized sidecar or tag
 * first, then the provider (a provider is the source when only plain lyrics
 * are on disk), then plain lyrics from the sidecar or the tag.
 */
export async function resolveFileLyrics(
  mediaPath: string,
  fetchProviderLyrics?: () => Promise<{ text?: string | null; subtitles?: string | null } | null>,
): Promise<FileLyrics> {
  const sidecar = findAdjacentLyricSidecar(mediaPath, { normalizeExtension: true });
  const embedded = await readEmbeddedLyrics(mediaPath);
  const local = [sidecar, embedded].filter((entry): entry is ClassifiedLyrics => entry != null);
  const localSynced = local.find((entry) => entry.synchronized);
  if (localSynced) return { lyrics: localSynced, sidecar, embedded };
  let provider: ClassifiedLyrics | null = null;
  if (fetchProviderLyrics) {
    try {
      provider = classifyLyricsForSidecar(await fetchProviderLyrics());
    } catch (error) {
      console.warn(`[Lyrics] Provider lookup failed for ${mediaPath}:`, error);
    }
  }
  return { lyrics: provider ?? local[0] ?? null, sidecar, embedded };
}

export type LyricSidecarChange = {
  /** The sidecar that now sits next to the file, or null. */
  path: string | null;
  written: boolean;
  removed: string[];
};

/**
 * Make the sidecars next to `mediaPath` match the save-lyrics setting: with it
 * on, `<stem>.lrc` (synchronized) or `<stem>.txt` exists for lyrics, and a
 * synchronized write replaces a plain sidecar; with it off, neither exists.
 */
export function applyLyricSidecar(
  mediaPath: string,
  resolved: FileLyrics,
  saveLyrics: boolean,
): LyricSidecarChange {
  const removed: string[] = [];
  const remove = (filePath: string) => {
    if (!fs.existsSync(filePath)) return;
    fs.unlinkSync(filePath);
    removed.push(filePath);
  };
  if (!saveLyrics) {
    for (const extension of LYRIC_SIDECAR_EXTENSIONS) remove(lyricSidecarPath(mediaPath, extension));
    return { path: null, written: false, removed };
  }
  const { lyrics, sidecar } = resolved;
  if (!lyrics) return { path: sidecar?.filePath ?? null, written: false, removed };
  if (sidecar && (sidecar.synchronized || !lyrics.synchronized)) {
    return { path: sidecar.filePath, written: false, removed };
  }
  const target = lyricSidecarPath(mediaPath, lyrics.extension);
  writeFileAtomic(target, `${lyrics.content}\n`, { encoding: "utf8" });
  if (sidecar && path.resolve(sidecar.filePath) !== path.resolve(target)) remove(sidecar.filePath);
  return { path: target, written: true, removed };
}
