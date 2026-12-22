import fs from "fs";
import path from "path";
import { db, withSqliteWriteGate } from "../../database.js";
import {
  invalidateArtistDownloadStatus,
  invalidateReleaseGroupDownloadStatus,
} from "../download/download-state.js";
import {
  captureLinkedExtras,
  emptyExtraDeletionResult,
  mergeExtraDeletionResults,
  releaseExtrasForDeletedTrackFiles,
  type ExtraDeletionResult,
} from "../extras/files/extra-file-deletion.js";
import { withAlbumFolder } from "../commands/disk-admission.js";
import { AlbumCommandService } from "../music/album-command-service.js";
import {
  describeScope,
  pathIsInsideScopeRoot,
  resolveDeletionScope,
  scopeIncludesFile,
  type DeletionScope,
  type DeletionScopeInput,
} from "./library-deletion-scope.js";
import {
  LibraryFilesService,
  removeEmptyParents,
} from "./library-files.js";
import { ArtistStatisticsService } from "../music/artist-statistics-service.js";
import { syncLibraryArtistMonitoring } from "../music/managed-artists.js";
import {
  resolveLibraryRootPath,
  resolveStoredLibraryPath,
} from "./library-paths.js";
import { recycleLibraryFile } from "./recycle-bin.js";
import { SQL_JSON_LIST, jsonList } from "../../utils/sql-id-list.js";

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
  file_type: string;
  quality: string | null;
  file_path: string;
  library_root: string;
  library_id: number | null;
  canonical_release_group_mbid: string | null;
};

const TRACK_FILE_DELETE_COLUMNS = `
  id, artist_metadata_id, file_type, quality, file_path, library_root, library_id,
  canonical_release_group_mbid
`;

function notFound(message: string): Error & { status?: number } {
  const error = new Error(message) as Error & { status?: number };
  error.status = 404;
  return error;
}

/**
 * Delete playable files for one deletion scope, one folder at a time.
 *
 * The file goes first and outside the writer gate, so a slow disk never holds
 * up other writers. Its row is only dropped once the file is gone (or was
 * already absent), shared extras are released in the same transaction, and
 * empty parents are pruned last so a retained extra still counts as content.
 */
async function deleteTrackFileRows(
  rows: TrackFileDeleteRow[],
  scope: DeletionScope,
): Promise<Omit<DeleteLibraryFilesResult, "unmonitored">> {
  const result = { deleted: 0, missing: 0, errors: 0, skippedOutsideRoot: 0, extras: emptyExtraDeletionResult() };
  const affectedArtistIds = new Set<string>();
  const folders = new Map<string, TrackFileDeleteRow[]>();
  for (const row of rows) {
    const folder = path.dirname(resolveStoredLibraryPath({ filePath: row.file_path, libraryRoot: row.library_root }));
    folders.set(folder, [...folders.get(folder) ?? [], row]);
  }

  const currentPath = db.prepare("SELECT file_path FROM TrackFiles WHERE id = ?").pluck();
  for (const [folder, folderRows] of folders) {
    // An import or rename of this album finishes first; a file it moved is no longer ours to delete.
    await withAlbumFolder(folder, { role: "other", commandId: 0, reason: "delete files" }, async () => {
      const removed: Array<{ row: TrackFileDeleteRow; resolvedPath: string; existed: boolean }> = [];
      for (const row of folderRows) {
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
          if (!recycleLibraryFile(resolvedPath)) await fs.promises.rm(resolvedPath);
          removed.push({ row, resolvedPath, existed: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fs.existsSync(resolvedPath)) {
            removed.push({ row, resolvedPath, existed: false });
            continue;
          }
          console.warn(`[LibraryDelete] Failed to delete ${resolvedPath}:`, error);
          result.errors += 1;
        }
      }
      if (removed.length === 0) return;

      const ids = removed.map(({ row }) => row.id);
      await withSqliteWriteGate(() => db.transaction(() => {
        // The FK from every extra table to TrackFiles is ON DELETE SET NULL, so
        // the links have to be read while the playable rows still exist.
        const linkedExtras = captureLinkedExtras(ids);
        db.prepare(`DELETE FROM TrackFiles WHERE id IN ${SQL_JSON_LIST}`).run(jsonList(ids));
        mergeExtraDeletionResults(result.extras, releaseExtrasForDeletedTrackFiles({
          scope,
          deletedTrackFileIds: ids,
          storedFilePaths: removed.map(({ row }) => row.file_path),
          linkedExtras,
        }));
      })(), "library-delete:folder");

      for (const { row, resolvedPath, existed } of removed) {
        if (existed) result.deleted += 1;
        else result.missing += 1;
        affectedArtistIds.add(String(row.artist_metadata_id));
        LibraryFilesService.emitFileDeleted({
          libraryFileId: row.id,
          artistId: row.artist_metadata_id,
          albumId: null,
          mediaId: null,
          fileType: row.file_type,
          filePath: resolvedPath,
          libraryRoot: row.library_root,
          quality: row.quality,
          reason: "manual-delete",
          missing: !existed,
        });
        const root = resolveLibraryRootPath(row.library_root, row.file_path);
        if (root) removeEmptyParents(path.dirname(resolvedPath), root);
      }
    });
  }

  // FILE_DELETED invalidates the global snapshot and the browser query, but
  // Artist list counts come from the persisted ArtistStatistics projection.
  // Refresh the bounded affected set before the route returns so the immediate
  // browser refetch cannot observe a stale numerator or size-on-disk value.
  if (affectedArtistIds.size > 0) {
    await withSqliteWriteGate(() => ArtistStatisticsService.refresh([...affectedArtistIds]), "library-delete:statistics");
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
        CAST(id AS TEXT) = CAST(? AS TEXT)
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
        "(provider = ? AND CAST(provider_id AS TEXT) = CAST(? AS TEXT))"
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
