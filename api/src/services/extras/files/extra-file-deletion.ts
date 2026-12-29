import { db } from "../../../database.js";
import type { ExtraFileTableName } from "./extra-file-service.js";
import { SQL_JSON_LIST, jsonList } from "../../../utils/sql-id-list.js";

const EXTRA_TABLES: ExtraFileTableName[] = ["MetadataFiles", "LyricFiles", "ExtraFiles"];

export type ExtraDeletionResult = {
  /** Library associations released from a shared extra. */
  released: number;
  /** Physical extras removed because the last association was released. */
  deleted: number;
  /** Physical extras kept because another Library or playable file still needs them. */
  retained: number;
  missing: number;
  errors: number;
};

type ExtraRow = {
  id: number;
  file_path: string;
  library_root: string;
  track_file_id: number | null;
};

export function emptyExtraDeletionResult(): ExtraDeletionResult {
  return { released: 0, deleted: 0, retained: 0, missing: 0, errors: 0 };
}

function selectLinkedExtras(table: ExtraFileTableName, trackFileIds: number[]): ExtraRow[] {
  if (trackFileIds.length === 0) return [];
  return db.prepare(`
    SELECT id, file_path, library_root, track_file_id
    FROM ${table}
    WHERE track_file_id IN ${SQL_JSON_LIST}
  `).all(jsonList(trackFileIds)) as ExtraRow[];
}

export type LinkedExtraSnapshot = Array<{ table: ExtraFileTableName; row: ExtraRow }>;

/**
 * Capture the extras linked to playable files *before* those files are deleted.
 *
 * `MetadataFiles.track_file_id`, `LyricFiles.track_file_id` and
 * `ExtraFiles.track_file_id` are all `ON DELETE SET NULL`. Reading them after
 * the TrackFiles row is gone returns nothing — the link has already been
 * erased — so a track's own lyrics and metadata silently outlived it, and worse,
 * they then looked like unowned folder-level extras to the folder sweep.
 */
export function captureLinkedExtras(trackFileIds: readonly number[]): LinkedExtraSnapshot {
  if (trackFileIds.length === 0) return [];
  const snapshot: LinkedExtraSnapshot = [];
  for (const table of EXTRA_TABLES) {
    for (const row of selectLinkedExtras(table, [...trackFileIds])) {
      snapshot.push({ table, row });
    }
  }
  return snapshot;
}

