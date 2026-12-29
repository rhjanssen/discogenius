import fs from "node:fs";

import { db } from "../../database.js";
import { queueBatchedWrite } from "../../database/write-batcher.js";
import { Config, getConfigSection } from "../config/config.js";
import {
  getLyricsForProviderMedia,
  type ResolvedLyrics,
} from "../extras/lyrics/lyric-service.js";
import { fetchLrclibLyrics, lrclibEnabled } from "../extras/lyrics/lrclib.js";
import { applyLyricSidecar, resolveFileLyrics } from "../extras/lyrics/lyrics-resolver.js";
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
  /** Look further when the file has no synchronized lyrics: the provider, then LRCLIB. Default true. */
  fetch?: boolean;
  /** Ask the provider's lyrics endpoint when the database has none. Default true. */
  network?: boolean;
  /** Upper bound for one track's lookup. */
  lookupTimeoutMs?: number;
  /** Upper bound for every lookup of one prefetch or import together. */
  budgetMs?: number;
  /** Checked before each file; returning true stops the batch promptly. */
  isCancelled?: () => boolean;
  /** Awaited before each file (for example to yield to pending/active imports). */
  onBeforeFile?: () => Promise<unknown>;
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
  title: string | null;
  artist: string | null;
  duration_seconds: number | null;
};

export type TrackLyricsMaterializeResult = {
  /** By TrackFiles.id; null: no source has lyrics for this file. */
  lyricsByFileId: Map<number, ResolvedLyrics | null>;
  /** Files without lyrics because a source did not answer; asking again later can still find them. */
  unanswered: Set<number>;
  discovered: number;
  saved: number;
  missing: number;
  /** Sidecars deleted because save-lyrics is off. */
  removed: number;
};

function fallbackLibraryRoot(row: TrackLyricsRow, resolvedFilePath: string): string {
  return resolveLibraryRootPath(row.library_root, resolvedFilePath)
    || (row.library_slot === "spatial" ? Config.getSpatialPath() : Config.getMusicPath());
}

function trackRowsForFileIds(fileIds: number[]): TrackLyricsRow[] {
  const uniqueIds = Array.from(new Set(fileIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return [];
  return db.prepare(`
    SELECT
      file.id,
      file.library_id,
      file.artist_metadata_id AS artist_id,
      NULL AS album_id,
      file.file_path,
      file.relative_path,
      file.library_root,
      file.library_slot,
      file.quality,
      file.provider,
      CAST(file.provider_id AS TEXT) AS provider_id,
      file.canonical_artist_mbid,
      file.canonical_release_group_mbid,
      file.canonical_release_mbid,
      file.canonical_track_mbid,
      file.canonical_recording_mbid,
      recording.title,
      COALESCE(credited.name, artist.name) AS artist,
      COALESCE(file.duration, recording.length_ms / 1000.0) AS duration_seconds
    FROM TrackFiles file
    LEFT JOIN Recordings recording ON recording.mbid = file.canonical_recording_mbid
    LEFT JOIN ArtistMetadata credited ON credited.mbid = recording.artist_mbid
    LEFT JOIN ArtistMetadata artist ON artist.id = file.artist_metadata_id
    WHERE file.file_type = 'track'
      AND file.id IN ${SQL_JSON_LIST}
    ORDER BY file.id ASC
  `).all(jsonList(uniqueIds)) as TrackLyricsRow[];
}

export class TrackLyricsMaterializer {
  /**
   * Resolve lyrics for files already in the library (sidecar, the file's own
   * tag, the provider, then LRCLIB), make the adjacent `.lrc` / `.txt` sidecar match
   * the save-lyrics setting, and return the same resolved values for the tag
   * writer.
   */
  static async materializeForFileIds(
    fileIds: number[],
    limits?: LyricsLookupLimits,
  ): Promise<TrackLyricsMaterializeResult> {
    const metadata = getConfigSection("metadata");
    const quality = getConfigSection("quality");
    // With both off nothing is fetched; the pass still removes sidecars.
    if (!metadata.save_lyrics && !quality.embed_lyrics) limits = { ...limits, fetch: false };
    return this.materializeRows(trackRowsForFileIds(fileIds), limits);
  }

  private static async materializeRows(
    rows: TrackLyricsRow[],
    limits?: LyricsLookupLimits,
  ): Promise<TrackLyricsMaterializeResult> {
    const result: TrackLyricsMaterializeResult = {
      lyricsByFileId: new Map(),
      unanswered: new Set(),
      discovered: 0,
      saved: 0,
      missing: 0,
      removed: 0,
    };
    if (rows.length === 0) return result;

    const metadata = getConfigSection("metadata");
    const { lookupTimeoutMs, deadline } = lookupLimits(limits);
    let timedOutLookups = 0;
    const bounded = async <T>(fileId: number, lookup: () => Promise<T | null>): Promise<T | null> => {
      const found = await lyricsWithin(lookup, Math.min(lookupTimeoutMs, deadline - Date.now())).catch(() => {
        result.unanswered.add(fileId);
        return null;
      });
      if (found === LOOKUP_TIMED_OUT) {
        timedOutLookups += 1;
        result.unanswered.add(fileId);
        return null;
      }
      return found;
    };

    const resolveRow = async (row: TrackLyricsRow): Promise<void> => {
      const provider = String(row.provider || "").trim();
      const providerId = String(row.provider_id || "").trim();
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      });
      if (!fs.existsSync(resolvedFilePath)) return;
      const lookup = limits?.fetch === false ? undefined : async () => {
        const offered = provider && providerId
          ? await bounded(row.id, () => getLyricsForProviderMedia(providerId, provider, { network: limits?.network }))
          : null;
        const { artist, title, duration_seconds: durationSeconds } = row;
        if (offered?.subtitles || !lrclibEnabled() || !artist || !title || !durationSeconds) return offered;
        const open = await bounded(row.id, () => fetchLrclibLyrics({ artist, title, durationSeconds }));
        return open?.subtitles || !offered ? open : offered;
      };
      const resolved = await resolveFileLyrics(resolvedFilePath, lookup);
      const sidecar = applyLyricSidecar(resolvedFilePath, resolved, metadata.save_lyrics === true);
      if (sidecar.written) result.saved++;
      result.removed += sidecar.removed.length;
      if (sidecar.removed.length > 0) {
        await queueBatchedWrite("lyrics:remove-sidecar-index", () => {
          for (const removed of sidecar.removed) db.prepare("DELETE FROM LyricFiles WHERE file_path = ?").run(removed);
        });
      }

      const classified = resolved.lyrics;
      if (!classified) {
        result.lyricsByFileId.set(row.id, null);
        result.missing++;
        return;
      }
      result.unanswered.delete(row.id);
      result.lyricsByFileId.set(row.id, {
        text: classified.text,
        subtitles: classified.subtitles,
        provider,
        matchType: "exact",
        sourceProviderId: providerId,
      });
      result.discovered++;
      if (!sidecar.path) return;
      const lyricPath = sidecar.path;

      const libraryRoot = fallbackLibraryRoot(row, resolvedFilePath);
      const index = {
        artistId: String(row.artist_id),
        albumId: row.album_id == null ? null : String(row.album_id),
        mediaId: providerId || null,
        trackFileId: row.id,
        libraryId: row.library_id,
        filePath: lyricPath,
        libraryRoot,
        fileType: "lyrics",
        expectedPath: lyricPath,
        librarySlot: row.library_slot,
        quality: row.quality,
        provider: provider || null,
        providerEntityType: "track",
        providerId: providerId || null,
        canonicalArtistMbid: row.canonical_artist_mbid,
        canonicalReleaseGroupMbid: row.canonical_release_group_mbid,
        canonicalReleaseMbid: row.canonical_release_mbid,
        canonicalTrackMbid: row.canonical_track_mbid,
        canonicalRecordingMbid: row.canonical_recording_mbid,
      };
      if (LibraryFilesService.findUnchangedTrackedAssetId(index) != null) return;
      const fileStat = await readLibraryFileStat(lyricPath);
      if (fileStat) {
        await queueBatchedWrite("lyrics:index-sidecar", () => {
          LibraryFilesService.upsertLibraryFile({ ...index, fileStat });
        });
      }
    };

    const pending = [...rows];
    const worker = async () => {
      while (pending.length > 0 && !limits?.isCancelled?.()) {
        const row = pending.shift();
        if (!row) continue;
        await limits?.onBeforeFile?.();
        if (limits?.isCancelled?.()) break;
        await resolveRow(row);
      }
    };
    const concurrency = limits?.onBeforeFile || limits?.isCancelled ? 1 : Math.min(4, rows.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (timedOutLookups > 0) {
      console.warn(
        `[Lyrics] ${timedOutLookups} lyrics lookup(s) did not answer in time; ` +
        "those tracks keep any lyrics already on disk and the lyrics refresh can fill them in later",
      );
    }
    return result;
  }
}

