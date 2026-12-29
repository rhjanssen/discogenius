import fs from "fs";
import path from "path";
import { db, withSqliteWriteGate } from "../../database.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";
import {
  invalidateArtistDownloadStatus,
  invalidateReleaseGroupDownloadStatus,
} from "../download/download-state.js";
import {
  captureLinkedExtras,
  emptyExtraDeletionResult,
  type ExtraDeletionResult,
  type LinkedExtraSnapshot,
} from "../extras/files/extra-file-deletion.js";
import { ExtraFileService, type ExtraFileTableName } from "../extras/files/extra-file-service.js";
import {
  albumFolderLane,
  currentDiskAdmissionCommandId,
  withAlbumFolder,
  withHddIoPermit,
  type DiskAdmissionMeta,
} from "../commands/disk-admission.js";
import { AlbumCommandService } from "../music/album-command-service.js";
import { ArtistStatisticsService } from "../music/artist-statistics-service.js";
import { syncLibraryArtistMonitoring } from "../music/managed-artists.js";
import {
  describeScope,
  pathIsInsideScopeRoot,
  resolveDeletionScope,
  scopeIncludesFile,
  type DeletionScope,
  type DeletionScopeInput,
} from "./library-deletion-scope.js";
import { FileMutationJournal } from "./file-mutation-journal.js";
import {
  LibraryFilesService,
  removeEmptyParents,
} from "./library-files.js";
import {
  resolveLibraryRootPath,
  resolveStoredLibraryPath,
} from "./library-paths.js";
import { withMediaFileLocks } from "./media-file-lock.js";
import {
  comparablePathColumnSql,
  directorySqlPrefixBounds,
  normalizeComparablePath,
  normalizeResolvedPath,
  warmCaseSensitivityCache,
} from "./path-utils.js";
import { recycleLibraryFile } from "./recycle-bin.js";
import type { RenameTableName } from "./rename-track-file-paths.js";

export type DeleteLibraryFilesResult = {
  deleted: number;
  missing: number;
  errors: number;
  /** Rows refused because their path could not be proven inside the target root. */
  skippedOutsideRoot: number;
  unmonitored: boolean;
  extras: ExtraDeletionResult;
};

export type DeleteLibraryFilesOptions = DeletionScopeInput;

type TrackFileDeleteRow = {
  id: number;
  artist_metadata_id: number;
  canonical_artist_mbid: string | null;
  file_type: string;
  quality: string | null;
  file_path: string;
  library_root: string;
  library_id: number | null;
  canonical_release_group_mbid: string | null;
};

type ExtraDeleteRow = {
  id: number;
  file_path: string;
  library_root: string;
  track_file_id: number | null;
};

type ExtraCandidate = {
  table: ExtraFileTableName;
  row: ExtraDeleteRow;
  mayRemovePhysicalFile: boolean;
};

type StagedDeletion =
  | { kind: "missing" }
  | { kind: "removed-direct" }
  | { kind: "staged"; intentId: string; stagedPath: string };

type CommittedFileMutation = {
  intentId: string;
  stagedPath: string;
  resolvedPath: string;
};

const EXTRA_TABLES: readonly ExtraFileTableName[] = ["MetadataFiles", "LyricFiles", "ExtraFiles"];
// Bounded below FMJ_OWNER_SLOTS (32) so concurrent folder deletes cannot exhaust
// live-owner slots and each SQLite write-gate transaction stays tiny.
const DELETE_CHUNK_SIZE = 10;

const TRACK_FILE_DELETE_COLUMNS = `
  id, artist_metadata_id, canonical_artist_mbid, file_type, quality, file_path,
  library_root, library_id, canonical_release_group_mbid
`;

function notFound(message: string): Error & { status?: number } {
  const error = new Error(message) as Error & { status?: number };
  error.status = 404;
  return error;
}

function deleteDiskMeta(reason: string): DiskAdmissionMeta {
  return {
    role: "other",
    commandId: currentDiskAdmissionCommandId(),
    reason,
  };
}

function storedDirectory(filePath: string): string {
  return normalizeComparablePath(path.dirname(filePath));
}

/**
 * Stage one managed file for crash-safe deletion outside the SQLite write gate.
 * Regular files use FileMutationJournal so a crash before DB commit restores
 * the original path and a crash after DB commit cleans up the staged path.
 */
async function stageManagedFileDeletion(input: {
  table: RenameTableName;
  id: number;
  storedPath: string;
  resolvedPath: string;
  diskMeta: DiskAdmissionMeta;
}): Promise<StagedDeletion> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(input.resolvedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  }

  if (stat.isFile()) {
    const intentId = await FileMutationJournal.prepare(
      input.table,
      input.id,
      input.storedPath,
      input.resolvedPath,
      null,
      { liveOwner: true },
    );
    try {
      const stagedPath = await FileMutationJournal.move(intentId);
      return { kind: "staged", intentId, stagedPath };
    } catch (error) {
      try {
        await FileMutationJournal.recoverOne(intentId);
      } catch (recoverError) {
        console.warn(`[LibraryDelete] Failed to roll back staging intent ${intentId}:`, recoverError);
      } finally {
        FileMutationJournal.releaseLiveOwner(intentId);
      }
      throw error;
    }
  }

  await withHddIoPermit(input.diskMeta, () => withMediaFileLocks([input.resolvedPath], async () => {
    if (!recycleLibraryFile(input.resolvedPath)) {
      await fs.promises.rm(input.resolvedPath);
    }
  }));
  return { kind: "removed-direct" };
}

/**
 * Finalize committed FileMutationJournal delete intents: move staged bytes to
 * the recycle bin (preserving original path) or remove them under hddIoPermit,
 * then drop the settled journal rows in one bounded write-gate batch.
 */
async function finalizeCommittedFileMutations(
  items: readonly CommittedFileMutation[],
  diskMeta: DiskAdmissionMeta,
): Promise<void> {
  if (items.length === 0) return;
  const settledIds: string[] = [];
  try {
    await withHddIoPermit(diskMeta, async () => {
      for (const item of items) {
        try {
          await withMediaFileLocks([item.stagedPath], async () => {
            if (!recycleLibraryFile(item.stagedPath, item.resolvedPath)) {
              await fs.promises.rm(item.stagedPath, { force: true });
            }
          });
          settledIds.push(item.intentId);
        } catch (error) {
          console.warn(
            `[LibraryDelete] Failed to finalize staged deletion ${item.stagedPath} (${item.resolvedPath}):`,
            error,
          );
        }
      }
    });
    if (settledIds.length > 0) {
      await withSqliteWriteGate(() => {
        db.prepare(`DELETE FROM FileMutationJournal WHERE id IN ${SQL_JSON_LIST}`).run(jsonList(settledIds));
      }, "file-mutation:settled");
    }
  } finally {
    for (const item of items) {
      FileMutationJournal.releaseLiveOwner(item.intentId);
    }
  }
}

async function rollbackPreparedFileMutations(intentIds: readonly string[]): Promise<void> {
  for (const intentId of intentIds) {
    try {
      await FileMutationJournal.recoverOne(intentId);
    } catch (error) {
      console.warn(`[LibraryDelete] Failed to roll back delete intent ${intentId}:`, error);
    } finally {
      FileMutationJournal.releaseLiveOwner(intentId);
    }
  }
}

/** Playable-file rows still recorded in the same stored directory (indexed read, outside write gate). */
function remainingSiblingTrackFilesOutsideGate(
  normalizedDirectory: string,
): Array<{ id: number; library_id: number | null; file_path: string }> {
  const bounds = directorySqlPrefixBounds(normalizedDirectory);
  const column = comparablePathColumnSql("file_path");
  const rows = db.prepare(`
    SELECT id, library_id, file_path
    FROM TrackFiles
    ${bounds ? `WHERE ${column} >= @lower AND ${column} < @upper` : ""}
  `).all(bounds ?? {}) as Array<{
    id: number;
    library_id: number | null;
    file_path: string;
  }>;
  return rows.filter((row) => storedDirectory(row.file_path) === normalizedDirectory);
}

/**
 * Folder-level extras (`track_file_id IS NULL`) in `normalizedDirectory`.
 * Uses `UNIQUE(file_path)` range seek + `idx_<table>_artist` (with `+track_file_id IS NULL`)
 * so SQLite never falls into the `idx_<table>_track_file (track_file_id IS NULL)` full scan.
 */
function selectFolderExtrasOutsideGate(
  table: ExtraFileTableName,
  normalizedDirectory: string,
  rawDirectories: readonly string[],
  artistKeys: readonly string[],
): ExtraDeleteRow[] {
  const byId = new Map<number, ExtraDeleteRow>();
  const rangeStmt = db.prepare(`
    SELECT id, file_path, library_root, track_file_id
    FROM ${table}
    WHERE file_path >= ? AND file_path < ?
  `);

  for (const rawDir of rawDirectories) {
    const trimmed = rawDir.replace(/[\\/]+$/, "");
    if (!trimmed) continue;
    const sep = trimmed.includes("\\") ? "\\" : "/";
    const nextChar = String.fromCharCode(sep.charCodeAt(0) + 1);
    for (const row of rangeStmt.all(`${trimmed}${sep}`, `${trimmed}${nextChar}`) as ExtraDeleteRow[]) {
      if (row.track_file_id == null && storedDirectory(row.file_path) === normalizedDirectory) {
        byId.set(row.id, row);
      }
    }
    if (sep === "\\") {
      const slashDir = trimmed.replaceAll("\\", "/");
      for (const row of rangeStmt.all(`${slashDir}/`, `${slashDir}0`) as ExtraDeleteRow[]) {
        if (row.track_file_id == null && storedDirectory(row.file_path) === normalizedDirectory) {
          byId.set(row.id, row);
        }
      }
    }
  }

  if (artistKeys.length > 0) {
    const artistStmt = db.prepare(`
      SELECT id, file_path, library_root, track_file_id
      FROM ${table}
      WHERE artist_id = ? AND +track_file_id IS NULL
    `);
    for (const artistKey of artistKeys) {
      for (const row of artistStmt.all(artistKey) as ExtraDeleteRow[]) {
        if (storedDirectory(row.file_path) === normalizedDirectory) {
          byId.set(row.id, row);
        }
      }
    }
  }

  return [...byId.values()];
}

type PlannedPhysicalExtra = ExtraCandidate & { resolvedPath: string };

/**
 * Release shared extras belonging to deleted TrackFiles inside `heldFolder`.
 * Any linked extra whose physical file sits in a different folder lane is
 * returned for the caller to process under its own `withAlbumFolder` so folder
 * locks never nest.
 */
async function releaseExtrasInHeldFolder(input: {
  scope: DeletionScope;
  candidates: readonly ExtraCandidate[];
  heldFolder: string;
  diskMeta: DiskAdmissionMeta;
  result: ExtraDeletionResult;
}): Promise<PlannedPhysicalExtra[]> {
  const { scope, heldFolder, diskMeta, result } = input;
  const heldLane = albumFolderLane(heldFolder);
  const associationOnly: ExtraCandidate[] = [];
  const sameFolderPhysical: PlannedPhysicalExtra[] = [];
  const deferredCrossFolder: PlannedPhysicalExtra[] = [];

  for (const candidate of input.candidates) {
    const associations = ExtraFileService.libraryIds(candidate.table, candidate.row.id);
    if (scope.kind === "library" && !associations.includes(scope.libraryId) && associations.length > 0) {
      result.retained += 1;
      continue;
    }
    const remainingAfterRelease = scope.kind === "all-libraries"
      ? []
      : associations.filter((libraryId) => libraryId !== scope.libraryId);

    if (remainingAfterRelease.length > 0 || !candidate.mayRemovePhysicalFile) {
      associationOnly.push(candidate);
      continue;
    }

    const resolvedPath = resolveStoredLibraryPath({
      filePath: candidate.row.file_path,
      libraryRoot: candidate.row.library_root,
    });
    const planned: PlannedPhysicalExtra = { ...candidate, resolvedPath };
    if (albumFolderLane(path.dirname(resolvedPath)) === heldLane) {
      sameFolderPhysical.push(planned);
    } else {
      deferredCrossFolder.push(planned);
    }
  }

  if (associationOnly.length > 0) {
    await withSqliteWriteGate(() => db.transaction(() => {
      for (const candidate of associationOnly) {
        const associations = ExtraFileService.libraryIds(candidate.table, candidate.row.id);
        if (scope.kind === "all-libraries") {
          for (const libraryId of associations) {
            ExtraFileService.releaseLibrary(candidate.table, candidate.row.id, libraryId);
          }
          result.released += associations.length;
        } else if (associations.includes(scope.libraryId)) {
          ExtraFileService.releaseLibrary(candidate.table, candidate.row.id, scope.libraryId);
          result.released += 1;
        }
        result.retained += 1;
      }
    })(), "library-delete:folder");
  }

  for (let start = 0; start < sameFolderPhysical.length; start += DELETE_CHUNK_SIZE) {
    const chunk = sameFolderPhysical.slice(start, start + DELETE_CHUNK_SIZE);
    const stagedItems: Array<{ extra: PlannedPhysicalExtra; staged: StagedDeletion }> = [];

    for (const extra of chunk) {
      try {
        const staged = await stageManagedFileDeletion({
          table: extra.table,
          id: extra.row.id,
          storedPath: extra.row.file_path,
          resolvedPath: extra.resolvedPath,
          diskMeta,
        });
        stagedItems.push({ extra, staged });
      } catch (error) {
        console.warn(`[LibraryDelete] Failed to delete extra ${extra.resolvedPath}:`, error);
        result.errors += 1;
      }
    }

    if (stagedItems.length === 0) continue;

    const committedMutations: CommittedFileMutation[] = [];
    const rollbackIntentIds: string[] = [];

    await withSqliteWriteGate(() => db.transaction(() => {
      for (const { extra, staged } of stagedItems) {
        const associations = ExtraFileService.libraryIds(extra.table, extra.row.id);
        const ownedElsewhere = scope.kind === "library" && (
          (!associations.includes(scope.libraryId) && associations.length > 0)
          || associations.some((libraryId) => libraryId !== scope.libraryId)
        );
        if (ownedElsewhere) {
          if (scope.kind === "library" && associations.includes(scope.libraryId)) {
            ExtraFileService.releaseLibrary(extra.table, extra.row.id, scope.libraryId);
            result.released += 1;
          }
          result.retained += 1;
          if (staged.kind === "staged") rollbackIntentIds.push(staged.intentId);
          continue;
        }

        db.exec("SAVEPOINT delete_extra_item");
        try {
          if (staged.kind === "staged") {
            FileMutationJournal.assertBeforeCommit(staged.intentId);
          }
          if (scope.kind === "all-libraries") {
            for (const libraryId of associations) {
              ExtraFileService.releaseLibrary(extra.table, extra.row.id, libraryId);
            }
            result.released += associations.length;
          } else if (associations.includes(scope.libraryId)) {
            ExtraFileService.releaseLibrary(extra.table, extra.row.id, scope.libraryId);
            result.released += 1;
          }
          db.prepare(`DELETE FROM ${extra.table} WHERE id = ?`).run(extra.row.id);
          if (staged.kind === "staged") {
            FileMutationJournal.markCommitted(staged.intentId);
            committedMutations.push({
              intentId: staged.intentId,
              stagedPath: staged.stagedPath,
              resolvedPath: extra.resolvedPath,
            });
          }
          db.exec("RELEASE SAVEPOINT delete_extra_item");
          if (staged.kind === "missing") result.missing += 1;
          else result.deleted += 1;
        } catch (error) {
          db.exec("ROLLBACK TO SAVEPOINT delete_extra_item");
          db.exec("RELEASE SAVEPOINT delete_extra_item");
          console.warn(`[LibraryDelete] Failed to commit extra deletion ${extra.resolvedPath}:`, error);
          result.errors += 1;
          if (staged.kind === "staged") rollbackIntentIds.push(staged.intentId);
        }
      }
    })(), "library-delete:folder");

    if (rollbackIntentIds.length > 0) {
      await rollbackPreparedFileMutations(rollbackIntentIds);
    }
    await finalizeCommittedFileMutations(committedMutations, diskMeta);
    if (start + DELETE_CHUNK_SIZE < sameFolderPhysical.length) {
      await yieldToEventLoop();
    }
  }

  return deferredCrossFolder;
}

/**
 * Delete playable files for one deletion scope, one folder at a time.
 *
 * Lock order is strictly `albumFolderLock -> hddIoPermit -> sqliteWriteGate`
 * (dropping the HDD permit before every write gate). Physical disk I/O never
 * runs inside `withSqliteWriteGate`: regular files are staged via
 * `FileMutationJournal`, DB rows commit in bounded write-gated chunks, staged
 * bytes are recycled or unlinked after commit, and artist statistics refresh
 * asynchronously with all rollups outside the write gate.
 */
async function deleteTrackFileRows(
  rows: TrackFileDeleteRow[],
  scope: DeletionScope,
): Promise<Omit<DeleteLibraryFilesResult, "unmonitored">> {
  const result = { deleted: 0, missing: 0, errors: 0, skippedOutsideRoot: 0, extras: emptyExtraDeletionResult() };
  const affectedArtistIds = new Set<string>();
  const folders = new Map<string, { folder: string; rows: TrackFileDeleteRow[] }>();
  for (const row of rows) {
    const resolvedPath = resolveStoredLibraryPath({ filePath: row.file_path, libraryRoot: row.library_root });
    const folder = path.dirname(resolvedPath);
    const key = normalizeResolvedPath(folder);
    const group = folders.get(key) ?? { folder, rows: [] };
    group.rows.push(row);
    folders.set(key, group);
  }

  await warmCaseSensitivityCache([...folders.values()].map((entry) => entry.folder));

  const currentPath = db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").pluck();
  const diskMeta = deleteDiskMeta("delete files");
  const deferredCrossFolderExtras: PlannedPhysicalExtra[] = [];

  for (const { folder, rows: folderRows } of folders.values()) {
    // An import or rename of this album finishes first; a file it moved is no longer ours to delete.
    await withAlbumFolder(folder, diskMeta, async () => {
      const folderDeletedRows: Array<{ row: TrackFileDeleteRow; resolvedPath: string; existed: boolean }> = [];
      const folderLinkedExtras: LinkedExtraSnapshot = [];
      const rootsToPrune = new Map<string, { dir: string; root: string }>();

      for (let start = 0; start < folderRows.length; start += DELETE_CHUNK_SIZE) {
        const chunk = folderRows.slice(start, start + DELETE_CHUNK_SIZE);
        const stagedChunk: Array<{
          row: TrackFileDeleteRow;
          resolvedPath: string;
          staged: StagedDeletion;
        }> = [];

        for (const row of chunk) {
          const storedPath = currentPath.get(row.id);
          if (storedPath !== row.file_path) {
            if (storedPath) result.errors += 1;
            continue;
          }
          const resolvedPath = resolveStoredLibraryPath({
            filePath: row.file_path,
            libraryRoot: row.library_root,
          });
          // Owning the row is not permission to delete the path it names. Prove the
          // resolved path is inside the target Library's configured root first.
          if (!pathIsInsideScopeRoot(scope, resolvedPath)) {
            console.warn(
              `[LibraryDelete] Deletion skipped outside managed root for ${describeScope(scope)}: `
              + `${resolvedPath}`,
            );
            result.skippedOutsideRoot += 1;
            continue;
          }
          try {
            const staged = await stageManagedFileDeletion({
              table: "TrackFiles",
              id: row.id,
              storedPath: row.file_path,
              resolvedPath,
              diskMeta,
            });
            stagedChunk.push({ row, resolvedPath, staged });
          } catch (error) {
            console.warn(`[LibraryDelete] Failed to delete ${resolvedPath}:`, error);
            result.errors += 1;
          }
        }

        if (stagedChunk.length === 0) continue;

        const committedMutations: CommittedFileMutation[] = [];
        const rollbackIntentIds: string[] = [];
        const committedRows: Array<{ row: TrackFileDeleteRow; resolvedPath: string; existed: boolean }> = [];

        await withSqliteWriteGate(() => db.transaction(() => {
          for (const item of stagedChunk) {
            db.exec("SAVEPOINT delete_track_item");
            try {
              if (item.staged.kind === "staged") {
                FileMutationJournal.assertBeforeCommit(item.staged.intentId);
              }
              // The FK from every extra table to TrackFiles is ON DELETE SET NULL,
              // so linked extras must be captured before the playable row goes.
              const linked = captureLinkedExtras([item.row.id]);
              db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(item.row.id);
              if (item.staged.kind === "staged") {
                FileMutationJournal.markCommitted(item.staged.intentId);
                committedMutations.push({
                  intentId: item.staged.intentId,
                  stagedPath: item.staged.stagedPath,
                  resolvedPath: item.resolvedPath,
                });
              }
              db.exec("RELEASE SAVEPOINT delete_track_item");
              folderLinkedExtras.push(...linked);
              committedRows.push({
                row: item.row,
                resolvedPath: item.resolvedPath,
                existed: item.staged.kind !== "missing",
              });
            } catch (error) {
              db.exec("ROLLBACK TO SAVEPOINT delete_track_item");
              db.exec("RELEASE SAVEPOINT delete_track_item");
              console.warn(`[LibraryDelete] Failed to commit deletion for ${item.resolvedPath}:`, error);
              result.errors += 1;
              if (item.staged.kind === "staged") {
                rollbackIntentIds.push(item.staged.intentId);
              }
            }
          }
        })(), "library-delete:folder");

        if (rollbackIntentIds.length > 0) {
          await rollbackPreparedFileMutations(rollbackIntentIds);
        }
        await finalizeCommittedFileMutations(committedMutations, diskMeta);

        for (const committed of committedRows) {
          folderDeletedRows.push(committed);
          if (committed.existed) result.deleted += 1;
          else result.missing += 1;
          affectedArtistIds.add(String(committed.row.artist_metadata_id));
          LibraryFilesService.emitFileDeleted({
            libraryFileId: committed.row.id,
            artistId: committed.row.artist_metadata_id,
            albumId: null,
            mediaId: null,
            fileType: committed.row.file_type,
            filePath: committed.resolvedPath,
            libraryRoot: committed.row.library_root,
            quality: committed.row.quality,
            reason: "manual-delete",
            missing: !committed.existed,
          });
          const root = resolveLibraryRootPath(committed.row.library_root, committed.row.file_path);
          if (root) {
            const dir = path.dirname(committed.resolvedPath);
            rootsToPrune.set(`${normalizeResolvedPath(dir)}::${normalizeResolvedPath(root)}`, { dir, root });
          }
        }

        if (start + DELETE_CHUNK_SIZE < folderRows.length) {
          await yieldToEventLoop();
        }
      }

      if (folderDeletedRows.length === 0) return;

      // Build deduplicated extra candidates outside the write gate: linked extras
      // first (they follow their deleted TrackFile), then folder-level extras once
      // this scope has no remaining playable files in the stored directory.
      const seenExtras = new Set<string>();
      const extraCandidates: ExtraCandidate[] = [];
      const deletedTrackIds = new Set(folderDeletedRows.map(({ row }) => row.id));

      for (const { table, row } of folderLinkedExtras) {
        if (row.track_file_id == null || !deletedTrackIds.has(row.track_file_id)) continue;
        const key = `${table}:${row.id}`;
        if (seenExtras.has(key)) continue;
        seenExtras.add(key);
        extraCandidates.push({ table, row, mayRemovePhysicalFile: true });
      }

      const rawDirsByNormalized = new Map<string, Set<string>>();
      const artistKeys = new Set<string>();
      for (const { row } of folderDeletedRows) {
        const normalizedDir = storedDirectory(row.file_path);
        if (normalizedDir) {
          const set = rawDirsByNormalized.get(normalizedDir) ?? new Set<string>();
          set.add(path.dirname(row.file_path));
          rawDirsByNormalized.set(normalizedDir, set);
        }
        artistKeys.add(String(row.artist_metadata_id));
        if (row.canonical_artist_mbid) artistKeys.add(row.canonical_artist_mbid);
      }

      const artistKeyList = [...artistKeys];
      for (const [normalizedDir, rawDirs] of rawDirsByNormalized) {
        const siblings = remainingSiblingTrackFilesOutsideGate(normalizedDir);
        const scopeStillHasContent = siblings.some((sibling) => scopeIncludesFile(scope, sibling));
        if (scopeStillHasContent) continue;

        const mayRemovePhysicalFile = siblings.length === 0;
        for (const table of EXTRA_TABLES) {
          for (const row of selectFolderExtrasOutsideGate(table, normalizedDir, [...rawDirs], artistKeyList)) {
            const key = `${table}:${row.id}`;
            if (seenExtras.has(key)) continue;
            seenExtras.add(key);
            extraCandidates.push({ table, row, mayRemovePhysicalFile });
          }
        }
      }

      if (extraCandidates.length > 0) {
        const deferred = await releaseExtrasInHeldFolder({
          scope,
          candidates: extraCandidates,
          heldFolder: folder,
          diskMeta,
          result: result.extras,
        });
        deferredCrossFolderExtras.push(...deferred);
      }

      if (rootsToPrune.size > 0) {
        await withHddIoPermit(diskMeta, async () => {
          for (const { dir, root } of rootsToPrune.values()) {
            removeEmptyParents(dir, root);
          }
        });
      }
    });
  }

  if (deferredCrossFolderExtras.length > 0) {
    const extrasByFolder = new Map<string, { folder: string; items: PlannedPhysicalExtra[] }>();
    for (const extra of deferredCrossFolderExtras) {
      const extraFolder = path.dirname(extra.resolvedPath);
      const key = normalizeResolvedPath(extraFolder);
      const group = extrasByFolder.get(key) ?? { folder: extraFolder, items: [] };
      group.items.push(extra);
      extrasByFolder.set(key, group);
    }
    for (const { folder: extraFolder, items } of extrasByFolder.values()) {
      await withAlbumFolder(extraFolder, diskMeta, async () => {
        await releaseExtrasInHeldFolder({
          scope,
          candidates: items,
          heldFolder: extraFolder,
          diskMeta,
          result: result.extras,
        });
      });
    }
  }

  // FILE_DELETED invalidates the global snapshot and the browser query, but
  // Artist list counts come from the persisted ArtistStatistics projection.
  // Refresh the bounded affected set asynchronously so all rollup reads run
  // outside the SQLite write gate and only the final projection write enters it.
  if (affectedArtistIds.size > 0) {
    await ArtistStatisticsService.refreshAsync([...affectedArtistIds]);
  }

  return result;
}

function selectScopedRows(sql: string, values: unknown[], scope: DeletionScope): TrackFileDeleteRow[] {
  const rows = db.prepare(sql).all(...values) as TrackFileDeleteRow[];
  return rows.filter((row) => scopeIncludesFile(scope, row));
}

/**
 * Manage → Delete files for an Album (optional legacy stereo/spatial slot).
 * Removes disk files and TrackFiles rows owned by the target Library only.
 * Does not delete MusicBrainz/catalog rows.
 */
export async function deleteReleaseGroupLibraryFiles(
  releaseGroupMbid: string,
  options: DeleteLibraryFilesOptions & {
    slot?: "stereo" | "spatial" | null;
    unmonitor?: boolean;
  } = {},
): Promise<DeleteLibraryFilesResult> {
  const scope = resolveDeletionScope(options);
  const releaseGroup = db.prepare(`
    SELECT mbid FROM Albums WHERE mbid = ?
  `).get(releaseGroupMbid) as { mbid?: string } | undefined;
  if (!releaseGroup?.mbid) {
    throw notFound("Album not found");
  }

  const slot = options.slot === "spatial" || options.slot === "stereo" ? options.slot : null;
  const rows = selectScopedRows(
    slot
      ? `SELECT ${TRACK_FILE_DELETE_COLUMNS}
         FROM TrackFiles
         WHERE canonical_release_group_mbid = ?
           AND library_slot = ?`
      : `SELECT ${TRACK_FILE_DELETE_COLUMNS}
         FROM TrackFiles
         WHERE canonical_release_group_mbid = ?`,
    slot ? [releaseGroupMbid, slot] : [releaseGroupMbid],
    scope,
  );

  const result = await deleteTrackFileRows(rows, scope);
  invalidateReleaseGroupDownloadStatus(releaseGroupMbid);

  let unmonitored = false;
  if (options.unmonitor) {
    // Unmonitor exactly the Library whose files were just deleted. Deleting
    // Stereo's files says nothing about whether Spatial still wants the Album.
    await withSqliteWriteGate(() => AlbumCommandService.updateAlbum(
      releaseGroupMbid,
      false,
      undefined,
      scope.kind === "library"
        ? { kind: "library", libraryId: scope.libraryId }
        : { kind: "all-audio-libraries" },
    ), "library-delete:unmonitor");
    unmonitored = true;
  }

  return { ...result, unmonitored };
}

/**
 * Manage → Delete files for an Artist within one Library.
 * Removes disk files + TrackFiles for the artist; keeps catalog/artist rows.
 */
export async function deleteArtistLibraryFiles(
  artistId: string,
  options: DeleteLibraryFilesOptions & { unmonitor?: boolean } = {},
): Promise<DeleteLibraryFilesResult> {
  const scope = resolveDeletionScope(options);
  const artist = db.prepare(`
    SELECT id FROM ArtistMetadata WHERE id = ?
  `).get(artistId) as { id?: number | string } | undefined;
  if (!artist?.id) {
    throw notFound("Artist not found");
  }

  const rows = selectScopedRows(
    `SELECT ${TRACK_FILE_DELETE_COLUMNS} FROM TrackFiles WHERE artist_metadata_id = ?`,
    [artistId],
    scope,
  );

  const releaseGroups = new Set(
    rows
      .map((row) => row.canonical_release_group_mbid)
      .filter((mbid): mbid is string => Boolean(mbid)),
  );

  const result = await deleteTrackFileRows(rows, scope);
  for (const releaseGroupMbid of releaseGroups) {
    invalidateReleaseGroupDownloadStatus(releaseGroupMbid);
  }
  invalidateArtistDownloadStatus(String(artistId));

  let unmonitored = false;
  if (options.unmonitor) {
    await withSqliteWriteGate(() => syncLibraryArtistMonitoring(artistId, false), "library-delete:unmonitor");
    unmonitored = true;
  }

  return { ...result, unmonitored };
}

/**
 * Manage → Delete files for a single canonical Track within one Library.
 *
 * Resolution is canonical only. The previous implementation also matched
 * `provider_id = <track mbid>`, which let an unrelated provider-native id
 * collide with a canonical Track MBID and delete another file entirely.
 */
export async function deleteTrackLibraryFiles(
  trackMbid: string,
  options: DeleteLibraryFilesOptions = {},
): Promise<DeleteLibraryFilesResult> {
  const scope = resolveDeletionScope(options);
  const track = db.prepare(`
    SELECT id, mbid FROM Tracks WHERE mbid = ?
  `).get(trackMbid) as { id?: number; mbid?: string } | undefined;
  if (!track?.mbid) {
    throw notFound("Track not found");
  }

  const rows = selectScopedRows(
    `SELECT ${TRACK_FILE_DELETE_COLUMNS}
     FROM TrackFiles
     WHERE canonical_track_mbid = ?
        OR (? IS NOT NULL AND track_id = ?)`,
    [trackMbid, track.id ?? null, track.id ?? null],
    scope,
  );

  const result = await deleteTrackFileRows(rows, scope);
  const releaseGroups = new Set(
    rows
      .map((row) => row.canonical_release_group_mbid)
      .filter((mbid): mbid is string => Boolean(mbid)),
  );
  for (const releaseGroupMbid of releaseGroups) {
    invalidateReleaseGroupDownloadStatus(releaseGroupMbid);
  }

  return { ...result, unmonitored: false };
}

/**
 * Manage → Delete files for a canonical music-video Recording within one Library.
 * Removes video + thumbnail/nfo TrackFiles; keeps the catalog Recording.
 */
export async function deleteVideoLibraryFiles(
  videoId: string,
  options: DeleteLibraryFilesOptions = {},
): Promise<DeleteLibraryFilesResult> {
  const scope = resolveDeletionScope(options);
  const recording = db.prepare(`
    SELECT id, mbid
    FROM Recordings
    WHERE is_video = 1
      AND (
        id = ?
        OR mbid = ?
      )
    LIMIT 1
  `).get(videoId, videoId) as { id?: number; mbid?: string | null } | undefined;

  const recordingId = recording?.id != null ? Number(recording.id) : null;
  const recordingMbid = recording?.mbid ? String(recording.mbid) : null;

  if (recordingId == null) {
    throw notFound("Video not found");
  }

  const providerItems = db.prepare(`
    SELECT item.provider, CAST(item.provider_id AS TEXT) AS provider_id
    FROM ProviderItems item
    JOIN ProviderVideoMatches video_match
      ON video_match.provider_video_item_id = item.id
     AND video_match.match_state = 'accepted'
    WHERE item.entity_type = 'video'
      AND video_match.recording_id = ?
  `).all(recordingId) as Array<{ provider: string; provider_id: string }>;

  const rows = providerItems.length > 0
    ? selectScopedRows(
      `SELECT ${TRACK_FILE_DELETE_COLUMNS}
       FROM TrackFiles
       WHERE file_type IN ('video', 'video_thumbnail', 'nfo')
         AND (
           recording_id = ?
           OR (? IS NOT NULL AND canonical_recording_mbid = ?)
           OR (
             provider_entity_type = 'video'
             AND (
               ${providerItems.map(() =>
        "(provider = ? AND provider_id = CAST(? AS TEXT))"
      ).join(" OR ")}
             )
           )
         )`,
      [
        recordingId,
        recordingMbid,
        recordingMbid,
        ...providerItems.flatMap((item) => [item.provider, item.provider_id]),
      ],
      scope,
    )
    : selectScopedRows(
      `SELECT ${TRACK_FILE_DELETE_COLUMNS}
       FROM TrackFiles
       WHERE file_type IN ('video', 'video_thumbnail', 'nfo')
         AND (
           recording_id = ?
           OR (? IS NOT NULL AND canonical_recording_mbid = ?)
         )`,
      [recordingId, recordingMbid, recordingMbid],
      scope,
    );

  const result = await deleteTrackFileRows(rows, scope);
  return { ...result, unmonitored: false };
}

/**
 * Delete specific TrackFiles by id (disk + DB). Used by track/video manage UIs.
 *
 * Exact row identity already names one Library per file, so the scope is only
 * used to release the right shared-extra associations.
 */
export async function deleteLibraryFilesByIds(
  fileIds: number[],
  options: DeleteLibraryFilesOptions = {},
): Promise<DeleteLibraryFilesResult> {
  const uniqueIds = Array.from(new Set(
    fileIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0),
  ));
  if (uniqueIds.length === 0) {
    return {
      deleted: 0,
      missing: 0,
      errors: 0,
      skippedOutsideRoot: 0,
      unmonitored: false,
      extras: emptyExtraDeletionResult(),
    };
  }

  const scope = resolveDeletionScope(options);
  const rows = selectScopedRows(
    `SELECT ${TRACK_FILE_DELETE_COLUMNS} FROM TrackFiles WHERE id IN ${SQL_JSON_LIST}`,
    [jsonList(uniqueIds)],
    scope,
  );

  const result = await deleteTrackFileRows(rows, scope);
  const releaseGroups = new Set(
    rows
      .map((row) => row.canonical_release_group_mbid)
      .filter((mbid): mbid is string => Boolean(mbid)),
  );
  for (const releaseGroupMbid of releaseGroups) {
    invalidateReleaseGroupDownloadStatus(releaseGroupMbid);
  }
  return { ...result, unmonitored: false };
}
