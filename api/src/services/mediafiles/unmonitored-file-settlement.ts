import path from "node:path";
import type { UnmonitoredFilesPreviewContract } from "../../contracts/config.js";
import { db, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import { CommandQueueManager } from "../commands/command-queue-manager.js";
import { getConfigSection } from "../config/config.js";
import { buildArtistFollowedSql, isArtistFollowed } from "../music/managed-artists.js";
import { LibraryFilesService } from "./library-files.js";
import { RenameTrackFileService } from "./rename-track-file-service.js";
import { classifyUnmonitoredFiles, type UnmonitoredFileDecision } from "./unmonitored-file-policy.js";

export interface SettlementResult {
  moved: number;
  deleted: number;
  missing: number;
  errors: number;
}

const SETTLEMENT_MOVE_CHUNK_SIZE = 10;

interface TrackAssignmentTuple {
  track_id: number;
  track_mbid: string | null;
  edition_id: number;
  edition_mbid: string | null;
  album_id: number;
  album_mbid: string | null;
  recording_id: number | null;
  recording_mbid: string | null;
}

interface FileRecordingIdentity {
  recording_id: number | null;
  canonical_recording_mbid: string | null;
}

const SIDECAR_TABLES = ["LyricFiles", "MetadataFiles", "ExtraFiles"] as const;
type SidecarTable = (typeof SIDECAR_TABLES)[number];

interface PreloadedMoveState {
  tracksById: Map<number, TrackAssignmentTuple>;
  trackIdByFile: Map<number, number | null>;
  recordingByFile: Map<number, FileRecordingIdentity>;
  sidecarsByTable: Record<SidecarTable, Set<number>>;
}

export const removesUnmonitoredFiles = () => getConfigSection("monitoring")?.remove_unmonitored_files === true;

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
  if (!removesUnmonitoredFiles() || !isArtistFollowed(artistId)) return { moved: 0, deleted: 0, missing: 0, errors: 0 };
  const oldFolders = new Map<string, { directory: string; libraryRoot: string }>();
  const heldUp = options.recordingIds ? [] : movesNotOnDisk(artistId);
  const decisions = decide(artistId, options.recordingIds);
  const moves = movesIn(decisions);
  if (moves.length > 0) {
    const moveState = preloadMoveState(moves, oldFolders);
    for (let start = 0; start < moves.length; start += SETTLEMENT_MOVE_CHUNK_SIZE) {
      const chunk = moves.slice(start, start + SETTLEMENT_MOVE_CHUNK_SIZE);
      await withSqliteWriteGate(() => assignMoves(chunk, moveState), "unmonitored-files:move");
      for (const move of chunk) console.log(`[unmonitored-files] move ${move.filePath}: ${move.reason}`);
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

  for (const row of heldUp) {
    oldFolders.set(path.dirname(row.file_path), { directory: path.dirname(row.file_path), libraryRoot: row.library_root });
  }
  // Last mover first on disk: it frees the name the better copy gets.
  const ids = [...new Set([...moves.map((move) => move.id).reverse(), ...heldUp.map((row) => row.id)])];
  const moved = ids.length > 0 ? await renameMovedFiles(artistId, ids, moves, oldFolders) : 0;
  const pruned = await LibraryFilesService.pruneUnmonitoredFiles(artistId, options);
  return { moved, ...pruned };
}

/** Moves that were decided, and not carried out on disk: a restart or an unfinished file operation came in between. */
function movesNotOnDisk(artistId: string): Array<{ id: number; file_path: string; library_root: string }> {
  return db.prepare(`
    SELECT file.id, file.file_path, file.library_root
    FROM ArtistMetadata artist
    CROSS JOIN TrackFiles file INDEXED BY idx_track_files_artist_metadata ON file.artist_metadata_id = artist.id
    WHERE artist.mbid = ? AND file.needs_rename = 1 AND file.expected_path IS NULL
  `).all(artistId) as Array<{ id: number; file_path: string; library_root: string }>;
}

function decide(artistId: string, recordingIds?: readonly number[]): UnmonitoredFileDecision[] {
  const candidates = LibraryFilesService.selectUnmonitoredFileRows(artistId).map((row) => row.id);
  return classifyUnmonitoredFiles(db, candidates, { mode: "coverage", recordingIds });
}

const movesIn = (decisions: readonly UnmonitoredFileDecision[]) => decisions.filter((decision) => decision.action === "move");

function preloadMoveState(
  moves: readonly UnmonitoredFileDecision[],
  oldFolders: Map<string, { directory: string; libraryRoot: string }>,
): PreloadedMoveState {
  const movedFileIds = new Set<number>();
  const allFileIds = new Set<number>();
  const trackIds = new Set<number>();
  for (const move of moves) {
    movedFileIds.add(move.id);
    allFileIds.add(move.id);
    if (move.replacesFileId != null) allFileIds.add(move.replacesFileId);
    if (move.trackId != null) trackIds.add(move.trackId);
  }

  const fileIdsJson = jsonList(Array.from(allFileIds));
  const trackIdByFile = new Map<number, number | null>();
  const recordingByFile = new Map<number, FileRecordingIdentity>();
  const fileRows = db.prepare(`
    SELECT id, file_path, library_root, track_id, recording_id, canonical_recording_mbid
    FROM TrackFiles
    WHERE id IN ${SQL_JSON_LIST}
  `).all(fileIdsJson) as Array<{
    id: number;
    file_path: string;
    library_root: string;
    track_id: number | null;
    recording_id: number | null;
    canonical_recording_mbid: string | null;
  }>;
  for (const row of fileRows) {
    trackIdByFile.set(row.id, row.track_id);
    recordingByFile.set(row.id, { recording_id: row.recording_id, canonical_recording_mbid: row.canonical_recording_mbid });
    if (movedFileIds.has(row.id)) {
      oldFolders.set(path.dirname(row.file_path), { directory: path.dirname(row.file_path), libraryRoot: row.library_root });
    }
    if (row.track_id != null) trackIds.add(row.track_id);
  }

  const tracksById = new Map<number, TrackAssignmentTuple>();
  if (trackIds.size > 0) {
    const trackIdsJson = jsonList(Array.from(trackIds));
    const trackRows = db.prepare(`
      SELECT track.id AS track_id, track.mbid AS track_mbid, edition.id AS edition_id, edition.mbid AS edition_mbid,
             album.id AS album_id, album.mbid AS album_mbid, recording.id AS recording_id, recording.mbid AS recording_mbid
      FROM Tracks track
      JOIN AlbumEditions edition ON edition.id = track.album_edition_id
      JOIN Albums album ON album.id = edition.release_group_id
      JOIN Recordings recording ON recording.id = track.recording_id
      WHERE track.id IN ${SQL_JSON_LIST}
    `).all(trackIdsJson) as TrackAssignmentTuple[];
    for (const row of trackRows) tracksById.set(row.track_id, row);
  }

  const sidecarsByTable: Record<SidecarTable, Set<number>> = {
    LyricFiles: new Set(db.prepare(`SELECT DISTINCT track_file_id FROM LyricFiles WHERE track_file_id IN ${SQL_JSON_LIST}`).pluck().all(fileIdsJson) as number[]),
    MetadataFiles: new Set(db.prepare(`SELECT DISTINCT track_file_id FROM MetadataFiles WHERE track_file_id IN ${SQL_JSON_LIST}`).pluck().all(fileIdsJson) as number[]),
    ExtraFiles: new Set(db.prepare(`SELECT DISTINCT track_file_id FROM ExtraFiles WHERE track_file_id IN ${SQL_JSON_LIST}`).pluck().all(fileIdsJson) as number[]),
  };

  return { tracksById, trackIdByFile, recordingByFile, sidecarsByTable };
}

function assignMoves(moves: readonly UnmonitoredFileDecision[], state: PreloadedMoveState): void {
  const updateTrackFile = db.prepare(`
    UPDATE TrackFiles
    SET track_id = @track_id, album_edition_id = @edition_id, release_group_id = @album_id, recording_id = @recording_id,
        canonical_track_mbid = @track_mbid, canonical_release_mbid = @edition_mbid,
        canonical_release_group_mbid = @album_mbid, canonical_recording_mbid = @recording_mbid,
        expected_path = NULL, needs_rename = 1
    WHERE id = @fileId
  `);
  const sidecarStatements = new Map<SidecarTable, ReturnType<typeof db.prepare>>();
  const updateSidecar = (table: SidecarTable) => {
    let stmt = sidecarStatements.get(table);
    if (!stmt) {
      stmt = db.prepare(`
        UPDATE ${table}
        SET canonical_track_mbid = @track_mbid, canonical_release_mbid = @edition_mbid,
            canonical_release_group_mbid = @album_mbid, canonical_recording_mbid = @recording_mbid
        WHERE track_file_id = @fileId
      `);
      sidecarStatements.set(table, stmt);
    }
    return stmt;
  };
  const assignToTrack = (fileId: number, trackId: number, keepRecording?: FileRecordingIdentity): void => {
    const track = state.tracksById.get(trackId);
    if (!track) throw new Error(`Missing preloaded track tuple for track ${trackId}`);
    const recording_id = keepRecording ? keepRecording.recording_id : track.recording_id;
    const recording_mbid = keepRecording ? keepRecording.canonical_recording_mbid : track.recording_mbid;
    updateTrackFile.run({ ...track, recording_id, recording_mbid, fileId });
    for (const table of SIDECAR_TABLES) {
      if (!state.sidecarsByTable[table].has(fileId)) continue;
      updateSidecar(table).run({
        track_mbid: track.track_mbid,
        edition_mbid: track.edition_mbid,
        album_mbid: track.album_mbid,
        recording_mbid,
        fileId,
      });
    }
    state.trackIdByFile.set(fileId, track.track_id);
    state.recordingByFile.set(fileId, { recording_id, canonical_recording_mbid: recording_mbid });
  };

  db.transaction(() => {
    for (const move of moves) {
      // The lesser copy takes the old place, still as the music it holds, and leaves as any other duplicate.
      if (move.replacesFileId != null) {
        const oldTrackId = state.trackIdByFile.get(move.id);
        const replacedRecording = state.recordingByFile.get(move.replacesFileId);
        if (oldTrackId == null || !replacedRecording) {
          throw new Error(`Missing preloaded file state for replacement ${move.replacesFileId} <- ${move.id}`);
        }
        assignToTrack(move.replacesFileId, oldTrackId, replacedRecording);
      }
      assignToTrack(move.id, move.trackId!);
    }
  })();
}

async function renameMovedFiles(
  artistId: string, ids: number[], moves: readonly UnmonitoredFileDecision[],
  oldFolders: Map<string, { directory: string; libraryRoot: string }>,
): Promise<number> {
  const replaced = moves.flatMap((move) => move.replacesFileId ?? []);
  if (replaced.length > 0) {
    await LibraryFilesService.pruneUnmonitoredFiles(artistId, { fileIds: replaced, filesOnly: true });
  }
  const { renamed, errors } = await RenameTrackFileService.executeRenameFiles(ids);
  if (renamed < ids.length) {
    console.warn(`[unmonitored-files] ${artistId}: ${ids.length - renamed} of ${ids.length} files wait in their old folder. ${errors[0]?.error ?? ""}`);
  }
  await LibraryFilesService.pruneLeftoversInEditionDirectories(oldFolders);
  await withSqliteWriteGate(
    () => CommandQueueManager.enqueueOrCoalesceRetagFiles(ids, `retag-files:moved:${ids.join(",")}`), "unmonitored-files:retag",
  );
  return renamed;
}

/** After an import: settle the unmonitored files that hold the same music. */
export async function settleImportedFiles(fileIds: readonly number[]): Promise<void> {
  if (!removesUnmonitoredFiles() || fileIds.length === 0) return;
  const recordingIds = db.prepare(`
    SELECT DISTINCT recording_id FROM TrackFiles WHERE id IN ${SQL_JSON_LIST} AND recording_id IS NOT NULL
  `).pluck().all(jsonList(fileIds)) as number[];
  const artistIds = db.prepare(`
    SELECT DISTINCT artist.mbid
    FROM TrackFiles file
    JOIN ArtistMetadata artist ON artist.id = file.artist_metadata_id
    WHERE file.recording_id IN ${SQL_JSON_LIST} AND artist.mbid IS NOT NULL
  `).pluck().all(jsonList(recordingIds)) as string[];
  for (const artistId of artistIds) await settleArtistFiles(artistId, { recordingIds, filesOnly: true });
}

function followedArtistIds(): string[] {
  return db.prepare(`SELECT a.mbid FROM ArtistMetadata a WHERE ${buildArtistFollowedSql("a")}`)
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
  const artists = removesUnmonitoredFiles() ? followedArtistIds() : [];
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
  }
  const byPath = [...folders.values()].sort((left, right) => left.path.localeCompare(right.path));
  return { ...total, folderCount: byPath.length, folders: byPath.slice(0, folderLimit) };
}
