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

export type PendingLyricsCursor = {
  phase: "null" | "lt" | "gt";
  lyricsState: string | null;
  id: number;
};

/**
 * Track files not yet reconciled under `state`, in `idx_track_files_lyrics_state`
 * order (`NULL`, then `< state`, then `> state`, ordered by `(lyrics_state, id)`).
 * Reads only the partial covering index without opening the TrackFiles heap.
 */
export function listPendingLyricsFilePage(
  cursor: PendingLyricsCursor | null,
  limit: number,
  state = lyricsStateKey(),
): { ids: number[]; nextCursor: PendingLyricsCursor | null } {
  const ids: number[] = [];
  let remaining = Math.max(0, limit);
  let phase: PendingLyricsCursor["phase"] = cursor?.phase ?? "null";
  let lastState: string | null = cursor?.lyricsState ?? null;
  let lastId = cursor?.id ?? 0;

  if (remaining > 0 && phase === "null") {
    const rows = db.prepare(`
      SELECT id FROM TrackFiles INDEXED BY idx_track_files_lyrics_state
      WHERE file_type = 'track' AND lyrics_state IS NULL AND id > ?
      ORDER BY id ASC LIMIT ?
    `).all(lastId, remaining) as Array<{ id: number }>;
    for (const row of rows) {
      ids.push(row.id);
      lastId = row.id;
    }
    remaining -= rows.length;
    if (remaining > 0) {
      phase = "lt";
      lastState = null;
      lastId = 0;
    }
  }

  for (const bound of ["lt", "gt"] as const) {
    if (remaining <= 0) break;
    if (phase !== bound) continue;
    const op = bound === "lt" ? "<" : ">";
    const rows = (lastState === null
      ? db.prepare(`
          SELECT id, lyrics_state FROM TrackFiles INDEXED BY idx_track_files_lyrics_state
          WHERE file_type = 'track' AND lyrics_state ${op} ?
          ORDER BY lyrics_state ASC, id ASC LIMIT ?
        `).all(state, remaining)
      : db.prepare(`
          SELECT id, lyrics_state FROM TrackFiles INDEXED BY idx_track_files_lyrics_state
          WHERE file_type = 'track' AND lyrics_state ${op} ? AND (lyrics_state, id) > (?, ?)
          ORDER BY lyrics_state ASC, id ASC LIMIT ?
        `).all(state, lastState, lastId, remaining)) as Array<{ id: number; lyrics_state: string }>;
    for (const row of rows) {
      ids.push(row.id);
      lastState = row.lyrics_state;
      lastId = row.id;
    }
    remaining -= rows.length;
    if (remaining > 0 && bound === "lt") {
      phase = "gt";
      lastState = null;
      lastId = 0;
    }
  }

  const nextCursor = ids.length > 0 && ids.length >= limit
    ? { phase, lyricsState: lastState, id: lastId }
    : null;
  return { ids, nextCursor };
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
