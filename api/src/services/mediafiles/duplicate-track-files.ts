import fs from "fs";
import { db, withSqliteWriteGate } from "../../database.js";
import { moveTrackFileToUnmapped } from "./track-file-unmap.js";
import { deleteLibraryFilesByIds } from "./library-file-delete-service.js";
import { compareAudioFidelity, observedFactsFromFile } from "../providers/audio-facts.js";

/**
 * One file per track per library (Lidarr's rule). When a rename would land a
 * file on a path that another file of the same song already claims, one stays:
 *
 * - a manual import does not push out the linked file: it goes to the unmapped
 *   files list (the file stays on disk);
 * - otherwise the file that is linked to the track stays, and of two linked
 *   files the one that sounds better.
 *
 * Two different songs that claim one path are no duplicates: an edition was
 * renumbered, and the rename moves both. Files of different editions or
 * libraries never collide here; those keep the conflict.
 */
export type DuplicateResolution =
  | { kind: "delete"; deleteIds: number[]; keepId: number }
  | { kind: "unmapped"; unmapIds: number[]; keepId: number };

export type TrackFileClaim = {
  id: number;
  library_id: number | null;
  album_edition_id: number | null;
  track_id: number | null;
  recording_id: number | null;
  file_path: string;
  manual: boolean;
  codec: string | null;
  bit_depth: number | null;
  sample_rate: number | null;
  bitrate: number | null;
};

export function classifyTrackPathCollision(mover: TrackFileClaim, occupant: TrackFileClaim): DuplicateResolution | null {
  if (mover.id === occupant.id) return null;
  if (mover.library_id !== occupant.library_id) return null;
  if (mover.album_edition_id == null || mover.album_edition_id !== occupant.album_edition_id) return null;
  if (mover.track_id == null && occupant.track_id == null) return null;
  // The name of an unlinked file proves nothing about the song in it.
  if (occupant.track_id == null && (occupant.recording_id == null || occupant.recording_id !== mover.recording_id)) return null;
  if (mover.track_id != null && occupant.track_id != null && mover.track_id !== occupant.track_id) return null;

  if (mover.manual && occupant.track_id != null) {
    return { kind: "unmapped", unmapIds: [mover.id], keepId: occupant.id };
  }
  const moverStays = occupant.track_id == null
    || (mover.track_id != null && compareAudioFidelity(factsOf(mover), factsOf(occupant)) > 0);
  const [keep, lose] = moverStays ? [mover, occupant] : [occupant, mover];
  return { kind: "delete", deleteIds: [lose.id], keepId: keep.id };
}

const factsOf = (file: TrackFileClaim) =>
  observedFactsFromFile({ ...file, bitrate: file.bitrate == null ? null : file.bitrate / 1000 });

export function loadTrackFileClaim(id: number): TrackFileClaim | null {
  const row = db.prepare(`
    SELECT id, library_id, album_edition_id, track_id, recording_id, file_path,
           codec, bit_depth, sample_rate, bitrate, provider, provider_id
    FROM TrackFiles WHERE id = ?
  `).get(id) as (Omit<TrackFileClaim, "manual"> & {
    provider: string | null;
    provider_id: string | null;
  }) | undefined;
  if (!row) return null;
  return {
    ...row,
    // Manual import clears the provider identity (canonical-manual-import-service);
    // downloaded files keep provider + provider_id even when unlinked.
    manual: row.provider == null && row.provider_id == null,
  };
}

export function findTrackPathOccupant(targetPath: string, excludeId: number): TrackFileClaim | null {
  const owners = db.prepare(`
    SELECT id FROM TrackFiles
    WHERE (file_path = ? OR expected_path = ?) AND id <> ?
    ORDER BY CASE WHEN file_path = ? THEN 0 ELSE 1 END, id
  `).all(targetPath, targetPath, excludeId, targetPath) as Array<{ id: number }>;
  for (const owner of owners) {
    const claim = loadTrackFileClaim(owner.id);
    if (claim) return claim;
  }
  return null;
}

export function planTrackPathCollision(moverId: number, targetPath: string): DuplicateResolution | null {
  const mover = loadTrackFileClaim(moverId);
  const occupant = findTrackPathOccupant(targetPath, moverId);
  if (!mover || !occupant) return null;
  // A row whose file is gone is not a second copy: the other file is the only one left.
  if (!fs.existsSync(mover.file_path) || !fs.existsSync(occupant.file_path)) return null;
  return classifyTrackPathCollision(mover, occupant);
}

export type DuplicateApplyResult = {
  deleted: number[];
  unmapped: number[];
  errors: string[];
};

export function moveToUnmapped(id: number, reason: string): boolean {
  return moveTrackFileToUnmapped(db, id, reason);
}

/**
 * Execute resolutions. Deletion goes through the normal delete service (root
 * guard, extras release, empty-folder pruning).
 */
export async function applyDuplicateResolutions(plans: DuplicateResolution[]): Promise<DuplicateApplyResult> {
  const result: DuplicateApplyResult = { deleted: [], unmapped: [], errors: [] };
  const handled = new Set<number>();
  for (const plan of plans) {
    if (plan.kind === "unmapped") {
      for (const id of plan.unmapIds) {
        if (handled.has(id)) continue;
        handled.add(id);
        if (await withSqliteWriteGate(
          () => moveToUnmapped(id, `Duplicate of track file ${plan.keepId}; manual import claims an occupied track`),
          "rename:resolve-duplicates",
        )) {
          result.unmapped.push(id);
        }
      }
      continue;
    }
    const ids = plan.deleteIds.filter((id) => !handled.has(id));
    ids.forEach((id) => handled.add(id));
    if (ids.length === 0) continue;
    // The copy to keep may have been deleted since the plan was made.
    if (!db.prepare("SELECT 1 FROM TrackFiles WHERE id = ?").get(plan.keepId)) continue;
    const deletion = await deleteLibraryFilesByIds(ids, { allLibraries: true });
    if (deletion.errors > 0 || deletion.skippedOutsideRoot > 0) {
      result.errors.push(`delete ${ids.join(",")}: ${deletion.errors} errors, ${deletion.skippedOutsideRoot} outside root`);
    }
    const remaining = new Set((db.prepare(
      `SELECT id FROM TrackFiles WHERE id IN (${ids.map(() => "?").join(",")})`,
    ).all(...ids) as Array<{ id: number }>).map((row) => row.id));
    result.deleted.push(...ids.filter((id) => !remaining.has(id)));
  }
  return result;
}
