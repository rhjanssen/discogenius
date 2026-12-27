import fs from "node:fs";
import path from "node:path";
import type { UnmonitoredFilesPreviewContract } from "../../contracts/config.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { CommandNames } from "../commands/command-names.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { getConfigSection } from "../config/config.js";
import { buildLibraryArtistActivePolicyExistsSql, isArtistLibraryMonitored } from "../music/managed-artists.js";
import { LibraryFilesService } from "./library-files.js";
import { RenameTrackFileService } from "./rename-track-file-service.js";
import { classifyUnmonitoredFiles, type UnmonitoredFileDecision } from "./unmonitored-file-policy.js";

export interface SettlementResult {
  moved: number;
  deleted: number;
  missing: number;
  errors: number;
}

const SETTLEMENT_MOVE_CHUNK_SIZE = 25;

const isEnabled = () => getConfigSection("monitoring")?.remove_unmonitored_files === true;

/**
 * Bring an artist's files in line with what curation monitors ("Remove
 * unmonitored files"): a file the monitored edition lacks, or has a lesser copy
 * of, moves to that edition; a file it has already is deleted.
 */
export async function settleArtistFiles(artistId: string, options: {
  recordingIds?: readonly number[];
  /** Skip artist-wide folder sweeps. Used after one import. */
  filesOnly?: boolean;
} = {}): Promise<SettlementResult> {
  if (!isEnabled() || !isArtistLibraryMonitored(artistId)) return { moved: 0, deleted: 0, missing: 0, errors: 0 };
  const oldFolders = new Map<string, { directory: string; libraryRoot: string }>();
  const decisions = decide(artistId, options.recordingIds);
  const moves = movesIn(decisions);
  if (moves.length > 0) {
    for (const { file_path, library_root } of db.prepare(`SELECT file_path, library_root FROM TrackFiles WHERE id IN ${SQL_JSON_LIST}`)
      .all(jsonList(moves.map((move) => move.id))) as Array<{ file_path: string; library_root: string }>) {
      oldFolders.set(path.dirname(file_path), { directory: path.dirname(file_path), libraryRoot: library_root });
    }
    for (let start = 0; start < moves.length; start += SETTLEMENT_MOVE_CHUNK_SIZE) {
      const chunk = moves.slice(start, start + SETTLEMENT_MOVE_CHUNK_SIZE);
      await withSqliteWriteGate(() => assignMoves(chunk), "unmonitored-files:move");
      if (start + SETTLEMENT_MOVE_CHUNK_SIZE < moves.length) {
        await yieldToEventLoop();
      }
    }
  }
  const kept = new Map<string, number>();
  for (const decision of decisions) {
    if (decision.action === "keep") kept.set(decision.reason, (kept.get(decision.reason) ?? 0) + 1);
  }
  for (const [reason, count] of kept) console.log(`[unmonitored-files] ${artistId}: ${count} kept, ${reason}`);

  const moved = moves.length > 0 ? await renameMovedFiles(artistId, moves, oldFolders) : 0;
  const pruned = await LibraryFilesService.pruneUnmonitoredFilesAsync(artistId, options);
  return { moved, ...pruned };
}

function decide(artistId: string, recordingIds?: readonly number[]): UnmonitoredFileDecision[] {
  const candidates = LibraryFilesService.selectUnmonitoredFileRows(artistId).map((row) => row.id);
  return classifyUnmonitoredFiles(db, candidates, { mode: "coverage", recordingIds });
}

const movesIn = (decisions: readonly UnmonitoredFileDecision[]) => decisions.filter((decision) => decision.action === "move");

function assignMoves(moves: readonly UnmonitoredFileDecision[]): void {
  const trackOfFile = db.prepare("SELECT track_id FROM TrackFiles WHERE id = ?").pluck();
  const recordingOfFile = db.prepare("SELECT recording_id, canonical_recording_mbid FROM TrackFiles WHERE id = ?");
  const keepRecording = db.prepare("UPDATE TrackFiles SET recording_id = ?, canonical_recording_mbid = ? WHERE id = ?");
  db.transaction(() => {
    for (const move of moves) {
      // The lesser copy takes the old place, still as the music it holds, and leaves as any other duplicate.
      if (move.replacesFileId != null) {
        const { recording_id, canonical_recording_mbid } = recordingOfFile.get(move.replacesFileId) as { recording_id: number | null; canonical_recording_mbid: string | null };
        assignToTrack(move.replacesFileId, trackOfFile.get(move.id) as number);
        keepRecording.run(recording_id, canonical_recording_mbid, move.replacesFileId);
      }
      assignToTrack(move.id, move.trackId!);
      console.log(`[unmonitored-files] move ${move.filePath}: ${move.reason}`);
    }
  })();
}

async function renameMovedFiles(
  artistId: string, moves: readonly UnmonitoredFileDecision[], oldFolders: Map<string, { directory: string; libraryRoot: string }>,
): Promise<number> {
  // Last mover first on disk: it frees the name the better copy gets.
  const ids = moves.map((move) => move.id).reverse();
  const replaced = moves.flatMap((move) => move.replacesFileId ?? []);
  if (replaced.length > 0) {
    await LibraryFilesService.pruneUnmonitoredFilesAsync(artistId, { fileIds: replaced, filesOnly: true });
  }
  const { renamed } = await RenameTrackFileService.executeRenameFiles(ids);
  await LibraryFilesService.pruneLeftoversInEditionDirectoriesAsync(oldFolders);
  await withSqliteWriteGate(
    () => CommandQueueManager.push(CommandNames.RetagFiles, { ids }, `retag-files:moved:${ids.join(",")}`), "unmonitored-files:retag",
  );
  return renamed;
}

function assignToTrack(fileId: number, trackId: number): void {
  const track = db.prepare(`
    SELECT track.id AS track_id, track.mbid AS track_mbid, edition.id AS edition_id, edition.mbid AS edition_mbid,
           album.id AS album_id, album.mbid AS album_mbid, recording.id AS recording_id, recording.mbid AS recording_mbid
    FROM Tracks track
    JOIN AlbumEditions edition ON edition.id = track.album_edition_id
    JOIN Albums album ON album.id = edition.release_group_id
    JOIN Recordings recording ON recording.id = track.recording_id
    WHERE track.id = ?
  `).get(trackId);
  db.prepare(`
    UPDATE TrackFiles SET track_id = @track_id, album_edition_id = @edition_id, release_group_id = @album_id, recording_id = @recording_id
    WHERE id = @fileId
  `).run({ ...track as object, fileId });
  for (const [table, key] of [["TrackFiles", "id"], ["LyricFiles", "track_file_id"], ["MetadataFiles", "track_file_id"], ["ExtraFiles", "track_file_id"]]) {
    db.prepare(`
      UPDATE ${table}
      SET canonical_track_mbid = @track_mbid, canonical_release_mbid = @edition_mbid,
          canonical_release_group_mbid = @album_mbid, canonical_recording_mbid = @recording_mbid
      WHERE ${key} = @fileId
    `).run({ ...track as object, fileId });
  }
}

/** After an import: settle the unmonitored files that hold the same music. */
export async function settleImportedRecordings(recordingIds: readonly number[]): Promise<void> {
  if (!isEnabled() || recordingIds.length === 0) return;
  const artistIds = db.prepare(`
    SELECT DISTINCT artist.mbid
    FROM TrackFiles file
    JOIN ArtistMetadata artist ON artist.id = file.artist_metadata_id
    WHERE file.recording_id IN ${SQL_JSON_LIST} AND artist.mbid IS NOT NULL
  `).pluck().all(jsonList(recordingIds)) as string[];
  for (const artistId of artistIds) await settleArtistFiles(artistId, { recordingIds, filesOnly: true });
}

function followedArtistIds(): string[] {
  return db.prepare(`SELECT a.mbid FROM ArtistMetadata a WHERE ${buildLibraryArtistActivePolicyExistsSql("a")}`)
    .pluck().all() as string[];
}

/** Housekeeping: settle every followed artist. */
export async function settleFollowedArtists(options: {
  isCancelled?: () => boolean;
  isTimedOut?: () => boolean;
  yieldToEventLoop?: () => Promise<void>;
  onProgress?: (completed: number, total: number) => void;
} = {}): Promise<SettlementResult> {
  const total: SettlementResult = { moved: 0, deleted: 0, missing: 0, errors: 0 };
  const artists = isEnabled() ? followedArtistIds() : [];
  for (let i = 0; i < artists.length; i++) {
    if (options.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options.isTimedOut?.()) break;
    await (options.yieldToEventLoop?.() ?? new Promise<void>((resolve) => setImmediate(resolve)));
    const result = await settleArtistFiles(artists[i]);
    for (const key of Object.keys(total) as Array<keyof SettlementResult>) total[key] += result[key];
    options.onProgress?.(i + 1, artists.length);
  }
  return total;
}

/** Read-only: the music "Remove unmonitored files" would remove right now, by folder. Covers and lyrics go with it. */
export async function previewUnmonitoredFiles(folderLimit = 500): Promise<UnmonitoredFilesPreviewContract> {
  const sizeOf = db.prepare("SELECT file_size FROM TrackFiles WHERE id = ?").pluck();
  const folders = new Map<string, { path: string; files: number; bytes: number }>();
  const total = { files: 0, bytes: 0, movedFiles: 0 };
  const count = (filePath: string, bytes: number) => {
    const folder = folders.get(path.dirname(filePath)) ?? { path: path.dirname(filePath), files: 0, bytes: 0 };
    folders.set(folder.path, folder);
    for (const sum of [total, folder]) {
      sum.files += 1;
      sum.bytes += bytes;
    }
  };
  for (const artistId of followedArtistIds()) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const decisions = decide(artistId);
    total.movedFiles += movesIn(decisions).length;
    for (const { id, filePath, action } of decisions) {
      if (action === "delete") count(filePath, Number(sizeOf.get(id) ?? 0));
    }
    for (const filePath of LibraryFilesService.leftoverMedia(artistId)) {
      count(filePath, fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0);
    }
  }
  const byPath = [...folders.values()].sort((left, right) => left.path.localeCompare(right.path));
  return { ...total, folderCount: byPath.length, folders: byPath.slice(0, folderLimit) };
}
