import path from "node:path";

import { db, runGatedChunkedWrite } from "../../database.js";
import { getConfigSection } from "../config/config.js";
import { lrclibEnabled } from "../extras/lyrics/lrclib.js";
import type { DiskAdmissionMeta } from "../commands/disk-admission.js";
import { resolveStoredLibraryPath } from "./library-paths.js";
import { retagUnderDiskAdmission } from "./lossless-library-conversion.js";
import { TrackLyricsMaterializer } from "./track-lyrics-materializer.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";

const LYRICS_TAG_KEYS: ReadonlySet<string> = new Set(["lyrics"]);

/** The settings and sources a reconciled file matches. A change makes every file pending again. */
export function lyricsStateKey(): string {
  const save = getConfigSection("metadata").save_lyrics === true;
  const embed = getConfigSection("quality").embed_lyrics === true;
  return `save=${Number(save)};embed=${Number(embed)}${lrclibEnabled() ? ";lrclib" : ""}`;
}

/** Track files not yet reconciled under `state`, in id order. Reads idx_track_files_lyrics_state. */
export function listPendingLyricsFileIds(afterId: number, limit: number, state = lyricsStateKey()): number[] {
  return (db.prepare(`
    SELECT id FROM TrackFiles
    WHERE file_type = 'track' AND (lyrics_state IS NULL OR lyrics_state <> ?) AND id > ?
    ORDER BY id LIMIT ?
  `).all(state, afterId, limit) as Array<{ id: number }>).map((row) => row.id);
}

export function countPendingLyricsFiles(state = lyricsStateKey()): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM TrackFiles
    WHERE file_type = 'track' AND (lyrics_state IS NULL OR lyrics_state <> ?)`).get(state) as { count: number }).count;
}

export type LyricsReconcileCounts = { files: number; written: number; removed: number; embedded: number; failed: number };

/**
 * Bring one batch of track files in line with the lyrics settings: sidecars
 * written from the file's tag, database-indexed lyrics or LRCLIB (save on) or deleted (save off),
 * lyrics embedded per album folder (embed on), then the batch is stamped so a
 * restart continues after it. Re-running a stamped batch changes nothing.
 */
const LYRICS_RECONCILE_CHUNK_SIZE = 25;

export type LyricsReconcileOptions = {
  isCancelled?: () => boolean;
  onBeforeFile?: () => Promise<unknown>;
};

export async function reconcileLyricsBatch(
  ids: number[],
  meta: DiskAdmissionMeta,
  options?: LyricsReconcileOptions,
): Promise<LyricsReconcileCounts> {
  const state = lyricsStateKey();
  const counts: LyricsReconcileCounts = { files: ids.length, written: 0, removed: 0, embedded: 0, failed: 0 };
  if (ids.length === 0) return counts;
  // A library-wide pass must not walk provider lyric endpoints: the file's tag,
  // its sidecar, lyrics already indexed in the database and LRCLIB are the sources.
  const materialized = await TrackLyricsMaterializer.materializeForFileIds(ids, {
    network: false,
    isCancelled: options?.isCancelled,
    onBeforeFile: options?.onBeforeFile,
  });
  counts.written = materialized.saved;
  counts.removed = materialized.removed;
  if (options?.isCancelled?.()) return counts;

  const done = new Set(ids.filter((id) => !materialized.unanswered.has(id)));
  if (getConfigSection("quality").embed_lyrics) {
    const rows = db.prepare(`SELECT id, file_path, library_root, relative_path FROM TrackFiles WHERE id IN ${SQL_JSON_LIST}`)
      .all(jsonList(ids)) as Array<{ id: number; file_path: string; library_root: string | null; relative_path: string | null }>;
    const byFolder = new Map<string, number[]>();
    for (const row of rows) {
      const folder = path.dirname(resolveStoredLibraryPath({
        filePath: row.file_path, libraryRoot: row.library_root, relativePath: row.relative_path,
      }));
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), row.id]);
    }
    for (const [folder, folderIds] of byFolder) {
      await options?.onBeforeFile?.();
      if (options?.isCancelled?.()) return counts;
      const result = await retagUnderDiskAdmission(folder, folderIds, meta, {
        onlyTagKeys: LYRICS_TAG_KEYS,
        lyricsByFileId: materialized.lyricsByFileId,
      });
      counts.embedded += result.retagged;
      for (const error of result.errors) {
        done.delete(error.id);
        counts.failed += 1;
      }
    }
  }

  if (done.size > 0) {
    const stamp = db.prepare("UPDATE TrackFiles SET lyrics_state = ? WHERE id = ?");
    await runGatedChunkedWrite(
      [...done],
      (id) => { stamp.run(state, id); },
      LYRICS_RECONCILE_CHUNK_SIZE,
      "lyrics:reconciled",
    );
  }
  return counts;
}
