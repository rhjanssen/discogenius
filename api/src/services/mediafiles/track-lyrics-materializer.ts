import fs from "node:fs";
import path from "node:path";

import { db } from "../../database.js";
import { queueBatchedWrite } from "../../database/write-batcher.js";
import { Config, getConfigSection } from "../config/config.js";
import {
  getLyricsForProviderMedia,
  type ResolvedLyrics,
} from "../extras/lyrics/lyric-service.js";
import {
  classifyLyricsForSidecar,
  findAdjacentLyricSidecar,
  isSynchronizedLyricContent,
  lyricSidecarPath,
} from "../extras/lyrics/lyric-sidecar.js";
import { LibraryFilesService, readLibraryFileStat } from "./library-files.js";
import { resolveLibraryRootPath, resolveStoredLibraryPath } from "./library-paths.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { readIntEnv } from "../../utils/env.js";

/**
 * Lyrics are optional extras. One track's lookup (the provider call plus the
 * walk over related recordings) gets this long; a whole album gets the
 * budget. Past either limit the track is filed without fetched lyrics and the
 * lyrics refresh can fill it in later, so a slow lyrics service can never
 * hold a download slot until the stalled-progress watchdog fires.
 */
export const LYRICS_LOOKUP_TIMEOUT_MS = readIntEnv("DISCOGENIUS_LYRICS_LOOKUP_TIMEOUT_MS", 20_000, 1);
export const LYRICS_ALBUM_BUDGET_MS = readIntEnv("DISCOGENIUS_LYRICS_ALBUM_BUDGET_MS", 5 * 60_000, 1);

export type LyricsLookupLimits = {
  /** Upper bound for one track's lookup. */
  lookupTimeoutMs?: number;
  /** Upper bound for every lookup of one prefetch or import together. */
  budgetMs?: number;
};

const LOOKUP_TIMED_OUT = Symbol("lyrics-lookup-timed-out");

/** Resolve to the lookup, or LOOKUP_TIMED_OUT once `ms` passes (ms <= 0 means "already late"). */
async function lyricsWithin<T>(lookup: () => Promise<T>, ms: number): Promise<T | typeof LOOKUP_TIMED_OUT> {
  if (ms <= 0) return LOOKUP_TIMED_OUT;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof LOOKUP_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(LOOKUP_TIMED_OUT), ms);
  });
  try {
    const pending = lookup();
    // A lookup that loses the race keeps running; never let it reject unhandled.
    pending.catch(() => undefined);
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function lookupLimits(limits?: LyricsLookupLimits): { lookupTimeoutMs: number; deadline: number } {
  const lookupTimeoutMs = Math.max(1, limits?.lookupTimeoutMs ?? LYRICS_LOOKUP_TIMEOUT_MS);
  const budgetMs = Math.max(1, limits?.budgetMs ?? LYRICS_ALBUM_BUDGET_MS);
  return { lookupTimeoutMs, deadline: Date.now() + budgetMs };
}

type TrackLyricsRow = {
  id: number;
  library_id: number;
  artist_id: number;
  album_id: number | null;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
  library_slot: string | null;
  quality: string | null;
  provider: string | null;
  provider_id: string;
  canonical_artist_mbid: string | null;
  canonical_release_group_mbid: string | null;
  canonical_release_mbid: string | null;
  canonical_track_mbid: string | null;
  canonical_recording_mbid: string | null;
};

export type TrackLyricsMaterializeResult = {
  lyricsByProviderMedia: Map<string, ResolvedLyrics | null>;
  discovered: number;
  saved: number;
  missing: number;
};

export function providerMediaLyricsKey(
  provider: string | null | undefined,
  providerMediaId: string | number | null | undefined,
): string {
  return `${String(provider || "").trim()}\u0000${String(providerMediaId ?? "").trim()}`;
}

function resolvedLyricsFromExistingSidecar(
  mediaPath: string,
  provider: string,
  providerId: string,
): { filePath: string; synchronized: boolean; lyrics: ResolvedLyrics } | null {
  const sidecar = findAdjacentLyricSidecar(mediaPath, { normalizeExtension: true });
  if (!sidecar) return null;
  return {
    filePath: sidecar.filePath,
    synchronized: sidecar.synchronized,
    lyrics: {
      text: sidecar.text,
      subtitles: sidecar.subtitles,
      provider,
      matchType: "exact",
      sourceProviderId: providerId,
    },
  };
}

function fallbackLibraryRoot(row: TrackLyricsRow, resolvedFilePath: string): string {
  return resolveLibraryRootPath(row.library_root, resolvedFilePath)
    || (row.library_slot === "spatial" ? Config.getSpatialPath() : Config.getMusicPath());
}

async function removeUnsyncedLyricSidecar(
  existingSidecar: { filePath: string; synchronized: boolean } | null,
  replacementPath: string,
): Promise<void> {
  if (!existingSidecar || existingSidecar.synchronized) return;
  const previousPath = path.resolve(existingSidecar.filePath);
  if (previousPath === path.resolve(replacementPath)) return;
  try {
    if (fs.existsSync(previousPath)) {
      fs.unlinkSync(previousPath);
    }
  } catch (error) {
    console.warn(`[Lyrics] Failed to remove unsynced sidecar ${previousPath}:`, error);
  }
  await queueBatchedWrite("lyrics:remove-sidecar-index", () => {
    db.prepare("DELETE FROM LyricFiles WHERE file_path = ?").run(existingSidecar.filePath);
  });
}

function trackRowsForFileIds(fileIds: number[]): TrackLyricsRow[] {
  const uniqueIds = Array.from(new Set(fileIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return [];
  return db.prepare(`
    SELECT
      id,
      library_id,
      artist_metadata_id AS artist_id,
      NULL AS album_id,
      file_path,
      relative_path,
      library_root,
      library_slot,
      quality,
      provider,
      CAST(provider_id AS TEXT) AS provider_id,
      canonical_artist_mbid,
      canonical_release_group_mbid,
      canonical_release_mbid,
      canonical_track_mbid,
      canonical_recording_mbid
    FROM TrackFiles
    WHERE file_type = 'track'
      AND id IN ${SQL_JSON_LIST}
    ORDER BY id ASC
  `).all(jsonList(uniqueIds)) as TrackLyricsRow[];
}

export class TrackLyricsMaterializer {
  /**
   * Resolve lyrics for files already in the library, save adjacent
   * synchronized `.lrc` or plain `.txt` sidecars when configured, and return
   * the same resolved values for the tag writer. A null entry is deliberate:
   * the following retag pass does not repeat a failed provider request.
   * Keyed by exact TrackFiles.id: a provider_id is unique only within (provider, entity_type),
   * and a fallback stamps a different provider than the command that queued the job.
   */
  static async materializeForFileIds(
    fileIds: number[],
    limits?: LyricsLookupLimits,
  ): Promise<TrackLyricsMaterializeResult> {
    const metadata = getConfigSection("metadata");
    const quality = getConfigSection("quality");
    if (!metadata.save_lyrics && !quality.embed_lyrics) {
      return {
        lyricsByProviderMedia: new Map(),
        discovered: 0,
        saved: 0,
        missing: 0,
      };
    }
    return this.materializeRows(trackRowsForFileIds(fileIds), limits);
  }

  private static async materializeRows(
    rows: TrackLyricsRow[],
    limits?: LyricsLookupLimits,
  ): Promise<TrackLyricsMaterializeResult> {
    const result: TrackLyricsMaterializeResult = {
      lyricsByProviderMedia: new Map(),
      discovered: 0,
      saved: 0,
      missing: 0,
    };
    if (rows.length === 0) return result;

    const metadata = getConfigSection("metadata");
    const resolutionPromises = new Map<string, Promise<ResolvedLyrics | null>>();
    const { lookupTimeoutMs, deadline } = lookupLimits(limits);
    let timedOutLookups = 0;
    const boundedLookup = async (providerId: string, provider: string): Promise<ResolvedLyrics | null> => {
      const found = await lyricsWithin(
        () => getLyricsForProviderMedia(providerId, provider),
        Math.min(lookupTimeoutMs, deadline - Date.now()),
      );
      if (found === LOOKUP_TIMED_OUT) {
        timedOutLookups += 1;
        return null;
      }
      return found;
    };

    const resolveRow = async (row: TrackLyricsRow): Promise<void> => {
      const provider = String(row.provider || "").trim();
      const providerId = String(row.provider_id || "").trim();
      if (!provider || !providerId) return;
      const key = providerMediaLyricsKey(provider, providerId);
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      });
      const existingSidecar = resolvedLyricsFromExistingSidecar(
        resolvedFilePath,
        provider,
        providerId,
      );

      let resolution = resolutionPromises.get(key);
      if (!resolution) {
        // A tiddl unsynced sidecar must not hide catalogue timed lyrics.
        // Keep a synchronized sidecar; otherwise try the provider/API and
        // fall back to whatever was already on disk.
        const existingHasSync = Boolean(
          existingSidecar?.synchronized
          || isSynchronizedLyricContent(existingSidecar?.lyrics.subtitles)
          || isSynchronizedLyricContent(existingSidecar?.lyrics.text),
        );
        resolution = (existingHasSync
          ? Promise.resolve(existingSidecar?.lyrics ?? null)
          : boundedLookup(providerId, provider)
            .then((apiLyrics) => apiLyrics || existingSidecar?.lyrics || null)
        ).catch((error) => {
          console.warn(`[Lyrics] Failed to resolve ${provider} track ${providerId}:`, error);
          return existingSidecar?.lyrics ?? null;
        });
        resolutionPromises.set(key, resolution);
      }

      const lyrics = await resolution;
      if (!lyrics) {
        result.lyricsByProviderMedia.set(key, null);
        result.missing++;
        return;
      }

      const classified = classifyLyricsForSidecar(lyrics);
      if (!classified) {
        result.lyricsByProviderMedia.set(key, null);
        result.missing++;
        return;
      }
      const normalizedLyrics: ResolvedLyrics = {
        ...lyrics,
        text: classified.text,
        subtitles: classified.subtitles,
      };
      result.lyricsByProviderMedia.set(key, normalizedLyrics);
      result.discovered++;
      const lyricPath = classified.synchronized
        ? lyricSidecarPath(resolvedFilePath, classified.extension)
        : (existingSidecar?.filePath ?? lyricSidecarPath(resolvedFilePath, classified.extension));

      if (metadata.save_lyrics || getConfigSection("quality").embed_lyrics) {
        // Persist a sidecar whenever we embed or the user asked to save lyrics.
        // Upgrade an unsynced tiddl sidecar when catalogue lyrics are timed.
        const shouldWrite = !fs.existsSync(lyricPath)
          || (classified.synchronized && existingSidecar && !existingSidecar.synchronized);
        if (shouldWrite) {
          fs.mkdirSync(path.dirname(lyricPath), { recursive: true });
          fs.writeFileSync(lyricPath, `${classified.content}\n`, "utf8");
          result.saved++;
        }
        if (classified.synchronized) {
          await removeUnsyncedLyricSidecar(existingSidecar, lyricPath);
        }
      }

      const fileStat = await readLibraryFileStat(lyricPath);
      if (fileStat) {
        const libraryRoot = fallbackLibraryRoot(row, resolvedFilePath);
        await queueBatchedWrite("lyrics:index-sidecar", () => { LibraryFilesService.upsertLibraryFile({
          artistId: String(row.artist_id),
          albumId: row.album_id == null ? null : String(row.album_id),
          mediaId: providerId,
          trackFileId: row.id,
          libraryId: row.library_id,
          filePath: lyricPath,
          libraryRoot,
          fileType: "lyrics",
          expectedPath: lyricPath,
          librarySlot: row.library_slot,
          quality: row.quality,
          provider,
          providerEntityType: "track",
          providerId,
          canonicalArtistMbid: row.canonical_artist_mbid,
          canonicalReleaseGroupMbid: row.canonical_release_group_mbid,
          canonicalReleaseMbid: row.canonical_release_mbid,
          canonicalTrackMbid: row.canonical_track_mbid,
          canonicalRecordingMbid: row.canonical_recording_mbid,
          fileStat,
        }); });
      }
    };

    const pending = [...rows];
    const worker = async () => {
      while (pending.length > 0) {
        const row = pending.shift();
        if (!row) continue;
        await resolveRow(row);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, () => worker()));
    if (timedOutLookups > 0) {
      console.warn(
        `[Lyrics] ${timedOutLookups} lyrics lookup(s) did not answer in time; ` +
        "those tracks keep any lyrics already on disk and the lyrics refresh can fill them in later",
      );
    }
    return result;
  }
}

