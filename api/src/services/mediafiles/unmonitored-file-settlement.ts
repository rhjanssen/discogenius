import path from "node:path";
import { db, withSqliteWriteGate } from "../../database.js";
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
    await withSqliteWriteGate(() => assignMoves(moves), "unmonitored-files:move");
  }
  const kept = new Map<string, number>();
  for (const decision of decisions) {
    if (decision.action === "keep") kept.set(decision.reason, (kept.get(decision.reason) ?? 0) + 1);
  }
  for (const [reason, count] of kept) console.log(`[unmonitored-files] ${artistId}: ${count} kept, ${reason}`);

  const moved = moves.length > 0 ? await renameMovedFiles(artistId, moves, oldFolders) : 0;
  // Ungated deletes fail at once while a worker holds the shared writer.
  const pruned = await withSqliteWriteGate(
    () => LibraryFilesService.pruneUnmonitoredFiles(artistId, options), "unmonitored-files:delete",
  );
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
    await withSqliteWriteGate(
      () => LibraryFilesService.pruneUnmonitoredFiles(artistId, { fileIds: replaced, filesOnly: true }), "unmonitored-files:delete",
    );
  }
  const { renamed } = await RenameTrackFileService.executeRenameFiles(ids);
  await withSqliteWriteGate(() => LibraryFilesService.pruneLeftoversInEditionDirectories(oldFolders), "unmonitored-files:delete");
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
} = {}): Promise<SettlementResult> {
  const total: SettlementResult = { moved: 0, deleted: 0, missing: 0, errors: 0 };
  for (const artistId of isEnabled() ? followedArtistIds() : []) {
    if (options.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options.isTimedOut?.()) break;
    await (options.yieldToEventLoop?.() ?? new Promise<void>((resolve) => setImmediate(resolve)));
    const result = await settleArtistFiles(artistId);
    for (const key of Object.keys(total) as Array<keyof SettlementResult>) total[key] += result[key];
  }
  return total;
}

/** Read-only: what "Remove unmonitored files" would do right now, by album folder. */
export function previewUnmonitoredFiles(sampleSize = 25) {
  const isCompilation = db.prepare(`
    SELECT album.secondary_types
    FROM TrackFiles file
    LEFT JOIN AlbumEditions edition ON edition.id = file.album_edition_id
    JOIN Albums album ON album.id = COALESCE(edition.release_group_id, file.release_group_id)
    WHERE file.id = ?
  `).pluck();
  const keptAlbum = db.prepare(`
    SELECT 1
    FROM TrackFiles file
    JOIN AlbumEditions owned ON owned.id = file.album_edition_id
    JOIN AlbumEditions sibling ON sibling.release_group_id = owned.release_group_id
    JOIN LibraryEditions monitored ON monitored.edition_id = sibling.id AND monitored.library_id = file.library_id
    WHERE file.id = ?
  `);
  const folders = { compilation: new Set<string>(), other: new Set<string>(), keptAlbum: new Set<string>() };
  let artists = 0;
  let files = 0;
  let movedFiles = 0;
  for (const artistId of followedArtistIds()) {
    const decisions = decide(artistId);
    movedFiles += movesIn(decisions).length;
    const deletes = decisions.filter((decision) => decision.action === "delete");
    if (deletes.length > 0) artists += 1;
    files += deletes.length;
    for (const { id, filePath } of deletes) {
      const folder = path.dirname(filePath);
      folders[/compilation|dj-mix|mixtape/i.test(String(isCompilation.get(id) ?? "")) ? "compilation" : "other"].add(folder);
      if (keptAlbum.get(id)) folders.keptAlbum.add(folder);
    }
  }
  const sample = (paths: ReadonlySet<string>) => [...paths].slice(0, sampleSize);
  return {
    artists,
    files,
    movedFiles,
    folders: folders.compilation.size + folders.other.size,
    compilationFolders: folders.compilation.size,
    otherFolders: folders.other.size,
    /** Folders whose album curation still keeps through another edition. */
    keptAlbumFolders: folders.keptAlbum.size,
    samples: { compilation: sample(folders.compilation), other: sample(folders.other), keptAlbum: sample(folders.keptAlbum) },
  };
}
