import fs from "fs";
import path from "path";
import { db } from "../../database.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { HISTORY_EVENT_TYPES, recordHistoryEvent } from "../commands/history-events.js";
import { compareAudioFidelity, observedFactsFromFile, type AudioFacts } from "../providers/audio-facts.js";
import { findAudioDamage, hasTrackLength } from "./audio-damage.js";
import { resolveLibraryRootPath, resolveStoredLibraryPath } from "./library-paths.js";
import { normalizeResolvedPath, resolvedPathIsInsideRoot } from "./path-utils.js";
import { removeLibraryFile } from "./recycle-bin.js";

/**
 * The only audio file an import may retire.
 *
 * `trackId` is `Tracks.id`: one row is one medium and position on one release.
 * A recording MBID and a provider track id are not fields. Both are shared by
 * other releases (a box set and the studio album that first issued the take),
 * so a signature that accepted them could name the wrong album's file.
 */
export type ReleaseTrackReplacement = {
  trackId: number;
  librarySlot: "stereo" | "spatial";
  newFilePath: string;
};

/**
 * The only video file an import may retire: the previous copy of this
 * provider video. `file_type = 'video'` is fixed in the query, so the target
 * cannot be an album track that happens to share a recording.
 */
export type VideoResourceReplacement = {
  provider: string;
  providerVideoId: string;
  newFilePath: string;
};

export type RetiredLibraryFile = {
  id: number;
  artistId: number | string | null;
  mediaId: string | null;
  quality: string | null;
  filePath: string;
  libraryRoot: string | null;
  resolvedPath: string;
};

type RetiredRow = {
  id: number;
  artist_id: number | string | null;
  media_id: string | null;
  quality: string | null;
  file_path: string;
  library_root: string | null;
};

function removeEmptyParents(startDir: string, stopDir: string): void {
  const stop = path.resolve(stopDir);
  const stopKey = normalizeResolvedPath(stop);
  let current = path.resolve(startDir);
  while (resolvedPathIsInsideRoot(current, stop) && normalizeResolvedPath(current) !== stopKey) {
    try {
      let ancestor = current;
      while (true) {
        const stat = fs.lstatSync(ancestor);
        if (stat.isSymbolicLink() || !stat.isDirectory()) return;
        if (normalizeResolvedPath(ancestor) === stopKey) break;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return;
        ancestor = parent;
      }
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

function samePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function isSameFile(left: string, right: string): boolean {
  try {
    const a = fs.statSync(left);
    const b = fs.statSync(right);
    return a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

function toRetired(row: RetiredRow, newFilePath: string): RetiredLibraryFile | null {
  const resolvedPath = resolveStoredLibraryPath({
    filePath: row.file_path,
    libraryRoot: row.library_root,
  });
  if (samePath(resolvedPath, newFilePath)) return null;
  return {
    id: row.id,
    artistId: row.artist_id,
    mediaId: row.media_id,
    quality: row.quality,
    filePath: row.file_path,
    libraryRoot: row.library_root,
    resolvedPath,
  };
}

/**
 * Name the release track the new file belongs to.
 * A track MBID is one `Tracks` row. Medium and position are the same row
 * when the MBID is absent (`UNIQUE(release_mbid, medium_position, position)`).
 * Neither input can name a different release's track.
 */
export function resolveReleaseTrackId(input: {
  trackMbid?: string | null;
  releaseMbid?: string | null;
  mediumPosition?: number | null;
  position?: number | null;
}): number | null {
  const trackMbid = String(input.trackMbid || "").trim();
  if (trackMbid) {
    const byMbid = db.prepare("SELECT id FROM Tracks WHERE mbid = ?").get(trackMbid) as { id: number } | undefined;
    if (byMbid) return byMbid.id;
  }

  const releaseMbid = String(input.releaseMbid || "").trim();
  const mediumPosition = Number(input.mediumPosition);
  const position = Number(input.position);
  if (
    !releaseMbid
    || !Number.isInteger(mediumPosition)
    || mediumPosition <= 0
    || !Number.isInteger(position)
    || position <= 0
  ) {
    return null;
  }

  const byPosition = db.prepare(`
    SELECT id
    FROM Tracks
    WHERE release_mbid = ?
      AND medium_position = ?
      AND position = ?
  `).get(releaseMbid, mediumPosition, position) as { id: number } | undefined;
  return byPosition?.id ?? null;
}

export function listPreviousReleaseTrackFiles(target: ReleaseTrackReplacement): RetiredLibraryFile[] {
  if (!Number.isInteger(target.trackId) || target.trackId <= 0) return [];
  if (target.librarySlot !== "stereo" && target.librarySlot !== "spatial") return [];
  const rows = db.prepare(`
    SELECT
      tf.id,
      tf.artist_metadata_id AS artist_id,
      CAST(tf.provider_id AS TEXT) AS media_id,
      tf.quality,
      tf.file_path,
      tf.library_root
    FROM TrackFiles tf
    WHERE tf.file_type = 'track'
      AND tf.library_slot = ?
      AND tf.file_path != ?
      AND (
        tf.track_id = ?
        OR tf.canonical_track_mbid = (SELECT mbid FROM Tracks WHERE id = ?)
      )
  `).all(target.librarySlot, target.newFilePath, target.trackId, target.trackId) as RetiredRow[];
  return rows.flatMap((row) => {
    const retired = toRetired(row, target.newFilePath);
    return retired ? [retired] : [];
  });
}

/**
 * The file an import would replace although it is the right song, plays, and
 * sounds better than the new one. The file at the new path counts too: it would
 * be overwritten.
 */
export async function findBetterReleaseTrackFile(
  target: ReleaseTrackReplacement,
  delivered: AudioFacts,
): Promise<string | null> {
  const rows = db.prepare(`
    SELECT file.file_path, file.library_root, file.codec, file.bit_depth, file.sample_rate,
      file.bitrate / 1000.0 AS bitrate, file.duration,
      COALESCE(track.length_ms, recording.length_ms) / 1000.0 AS track_length, source.duration_ms / 1000.0 AS source_length,
      (file.provider_item_id IS NULL OR EXISTS (
        SELECT 1 FROM ProviderTrackMatches own
        WHERE own.provider_track_item_id = file.provider_item_id
          AND own.recording_id = file.recording_id AND own.match_state = 'accepted'
      )) AS source_accepted
    FROM TrackFiles file
    LEFT JOIN Tracks track ON track.id = file.track_id
    LEFT JOIN Recordings recording ON recording.id = file.recording_id
    LEFT JOIN ProviderItems source ON source.id = file.provider_item_id
    WHERE file.file_type = 'track' AND file.library_slot = ?
      AND (file.track_id = ? OR file.canonical_track_mbid = (SELECT mbid FROM Tracks WHERE id = ?))
  `).all(target.librarySlot, target.trackId, target.trackId) as Array<{
    file_path: string; library_root: string | null; codec: string | null; bit_depth: number | null; sample_rate: number | null;
    bitrate: number | null; duration: number | null; track_length: number | null; source_length: number | null; source_accepted: number;
  }>;
  for (const row of rows) {
    if (!row.duration || compareAudioFidelity(observedFactsFromFile(row), delivered) <= 0) continue;
    if (!hasTrackLength({
      file: row.duration, track: row.track_length, source: row.source_length, sourceAccepted: row.source_accepted === 1,
    })) continue;
    const filePath = resolveStoredLibraryPath({ filePath: row.file_path, libraryRoot: row.library_root });
    const present = await fs.promises.access(filePath).then(() => true, () => false);
    if (present && await findAudioDamage(filePath) === null) return filePath;
  }
  return null;
}

export function listPreviousVideoFiles(target: VideoResourceReplacement): RetiredLibraryFile[] {
  const provider = String(target.provider || "").trim();
  const providerVideoId = String(target.providerVideoId || "").trim();
  if (!provider || !providerVideoId) return [];
  const rows = db.prepare(`
    SELECT
      tf.id,
      tf.artist_metadata_id AS artist_id,
      CAST(tf.provider_id AS TEXT) AS media_id,
      tf.quality,
      tf.file_path,
      tf.library_root
    FROM TrackFiles tf
    WHERE tf.file_type = 'video'
      AND tf.library_slot = 'video'
      AND tf.provider = ?
      AND tf.provider_entity_type = 'video'
      AND tf.provider_id = ?
      AND tf.file_path != ?
  `).all(provider, providerVideoId, target.newFilePath) as RetiredRow[];
  return rows.flatMap((row) => {
    const retired = toRetired(row, target.newFilePath);
    return retired ? [retired] : [];
  });
}

/** Delete the bytes. Database rows stay until `forgetRetiredLibraryFileRows`. */
export function unlinkRetiredLibraryFiles(
  rows: readonly RetiredLibraryFile[],
  newFilePath: string,
  fileType: "track" | "video",
): RetiredLibraryFile[] {
  const unlinked: RetiredLibraryFile[] = [];
  for (const row of rows) {
    if (samePath(row.resolvedPath, newFilePath)) continue;
    try {
      // A stored path can name the new file under another spelling (bind
      // mount, symlink, case-insensitive or normalising filesystem). Deleting
      // it would delete the file this import just placed; only its stale row
      // goes.
      if (isSameFile(row.resolvedPath, newFilePath)) {
        unlinked.push(row);
        continue;
      }
      if (fs.existsSync(row.resolvedPath)) {
        removeLibraryFile(row.resolvedPath);
        console.log(`[Organizer] Deleted old ${fileType} file (replaced by upgrade): ${row.resolvedPath}`);
        const libraryRoot = resolveLibraryRootPath(row.libraryRoot, row.resolvedPath);
        if (libraryRoot) {
          removeEmptyParents(path.dirname(row.resolvedPath), libraryRoot);
        }
      }
      unlinked.push(row);
    } catch (error) {
      console.warn(`[Organizer] Failed to delete old file: ${row.filePath}`, error);
    }
  }
  return unlinked;
}

/** Database only. Call inside the write gate, after the bytes are gone. */
export function forgetRetiredLibraryFileRows(
  rows: readonly RetiredLibraryFile[],
  replacementPath: string,
  fileType: "track" | "video",
): void {
  if (rows.length === 0) return;
  for (const row of rows) {
    try {
      recordHistoryEvent({
        artistId: row.artistId,
        albumId: null,
        mediaId: row.mediaId,
        libraryFileId: row.id,
        eventType: HISTORY_EVENT_TYPES.TrackFileDeleted,
        quality: row.quality,
        data: {
          deletedPath: row.resolvedPath,
          replacementPath,
          fileType,
        },
      });
    } catch (error) {
      console.warn(`[Organizer] Failed to record replacement delete history for ${row.resolvedPath}:`, error);
    }
  }
  db.prepare(`DELETE FROM TrackFiles WHERE id IN ${SQL_JSON_LIST}`).run(
    jsonList(rows.map((row) => row.id)),
  );
}
