import fs from "fs";
import path from "path";
import { createHash } from "node:crypto";
import { db, withSqliteWriteGate } from "../../database.js";
import { currentDiskAdmissionCommandId, withAlbumFolders, withHddIoPermit } from "../commands/disk-admission.js";
import { withMediaFileLocks } from "./media-file-lock.js";
import { Config } from "../config/config.js";
import { HISTORY_EVENT_TYPES, recordHistoryEvent } from "../commands/history-events.js";
import { currentRenamePath, renamePathsMatch, resolveLibraryRootPath, resolveStoredLibraryPath } from "./library-paths.js";
import {
  LibraryFilesService,
  createExpectedPathCache,
  preloadExpectedPathIdentities,
  removeEmptyParents,
  type RenameApplyResult,
  type RenamePreviewItem,
  type RenameScopeOptions,
  type RenameStatusSummary,
} from "./library-files.js";
import { allowsInlineVideoPlacement } from "./video-folder-layout.js";
import { normalizeResolvedPath } from "./path-utils.js";
import { loadArtistMetadataIdentity } from "../music/managed-artists.js";
import { FileMutationJournal } from "./file-mutation-journal.js";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";
import { artistLocaleAliasesPending } from "../metadata/artist-locale-names.js";
import { audioDuplicateCandidate, proveAudioDuplicate } from "./audio-duplicate-proof.js";
import {
  applyDuplicateResolutions,
  planTrackPathCollision,
  type DuplicateApplyResult,
  type DuplicateResolution,
} from "./duplicate-track-files.js";
import {
  buildRenameFilters,
  buildRenameStatusSummary,
  decodeSyntheticId,
  encodeSyntheticId,
  isSameScopeSidecarOccupant,
  isScopedSidecar,
  METADATA_FILE_MEDIA_ID_SQL,
  tableIdColumn,
  tableTouchedAtColumn,
  type RenameFileEvent,
  type RenameLibraryFileRow,
  type RenameTableName,
} from "./rename-track-file-paths.js";

async function commitRenameRecords(
  dbUpdates: Array<{ sql: string; args: unknown[] }>,
  historyEvents: Array<Parameters<typeof recordHistoryEvent>[0]>,
  intentId?: string | null,
  assertFilesUnchanged?: () => void,
): Promise<void> {
  if (dbUpdates.length === 0 && historyEvents.length === 0) return;
  await withSqliteWriteGate(() => db.transaction(() => {
    if (intentId) FileMutationJournal.assertBeforeCommit(intentId);
    assertFilesUnchanged?.();
    for (const update of dbUpdates) {
      db.prepare(update.sql).run(...update.args);
    }
    for (const event of historyEvents) {
      try {
        recordHistoryEvent(event);
      } catch (historyError) {
        console.warn("[RenameTrackFileService] Failed to record rename history:", historyError);
      }
    }
    if (intentId) FileMutationJournal.markCommitted(intentId);
  })(), "rename:commit");
}

function yieldRenameLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function sidecarContentsMatch(source: string, destination: string): Promise<boolean> {
  const sourceStat = fs.lstatSync(source);
  const destinationStat = fs.lstatSync(destination);
  if (!sourceStat.isFile() || !destinationStat.isFile() || sourceStat.size !== destinationStat.size) return false;
  const sourceIdentity = sidecarFileIdentity(source);
  const destinationIdentity = sidecarFileIdentity(destination);
  const digest = async (file: string): Promise<string> => {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
  };
  const [sourceHash, destinationHash] = await Promise.all([digest(source), digest(destination)]);
  return sourceHash === destinationHash && sourceIdentity === sidecarFileIdentity(source)
    && destinationIdentity === sidecarFileIdentity(destination);
}

import { pathsDifferOnlyByCase, sameDirectoryEntry, renameToCanonicalCase } from "./path-utils.js";
export { pathsDifferOnlyByCase, sameDirectoryEntry, renameToCanonicalCase };

/** The one library that owns this root; null keeps the row's library. */
function libraryIdForRoot(root: string): number | null {
  const owners = (db.prepare("SELECT id, root_path FROM Libraries").all() as Array<{ id: number; root_path: string }>)
    .filter((library) => normalizeResolvedPath(library.root_path) === normalizeResolvedPath(root));
  return owners.length === 1 ? owners[0].id : null;
}

function sidecarFileIdentity(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error(`Sidecar changed to a non-file: ${file}`);
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
}

// Files the rename *preview* lists. Extras (cover/nfo/lyrics/thumbnails) are not
// shown as their own rename decisions — Lidarr's preview lists only track files and
// moves extras as a side effect (ExtraService.MoveFilesAfterRename). The apply path
// still renames extras, so this only changes what the user reviews.
const MEDIA_RENAME_FILE_TYPES = ["track", "video"] as const;

function describeDuplicateResolution(plan: DuplicateResolution, fileId: number, expectedPath: string): string {
  if (plan.kind === "unmapped") return `Manually imported duplicate of ${expectedPath}. Apply moves it to unmapped files.`;
  return plan.keepId === fileId
    ? `The library has this song twice. Apply deletes the lesser copy at ${expectedPath} and moves this file there.`
    : `The library has this song twice. Apply deletes this copy and keeps ${expectedPath}.`;
}

export class RenameTrackFileService {
  private static getRenameRows(
    options: RenameScopeOptions = {},
    mediaOnly = false,
  ): RenameLibraryFileRow[] {
    const { where, params } = buildRenameFilters(options);
    if (mediaOnly) {
      where.push(`lf.file_type IN (${MEDIA_RENAME_FILE_TYPES.map(() => "?").join(",")})`);
      params.push(...MEDIA_RENAME_FILE_TYPES);
    }

    const sql = `
      SELECT id, artist_metadata_id, album_id, media_id,
             canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
             release_group_id, album_edition_id,
             file_path, relative_path, library_root, file_type, extension, library_slot,
             provider, provider_entity_type, provider_id,
             quality, codec, bitrate, sample_rate, bit_depth, channels
      FROM (
        SELECT id, artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id, provider_id AS media_id,
               canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
               release_group_id, album_edition_id,
               file_path, relative_path, library_root, file_type, extension, library_slot,
               provider, provider_entity_type, provider_id,
               quality, codec, bitrate, sample_rate, bit_depth, channels, created_at
        FROM TrackFiles

        UNION ALL

        SELECT id + 10000000 AS id, artist_id AS artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
               ${METADATA_FILE_MEDIA_ID_SQL} AS media_id,
               canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
               NULL AS release_group_id, NULL AS album_edition_id,
               file_path AS file_path, relative_path AS relative_path, library_root AS library_root, file_type AS file_type, extension AS extension, library_slot AS library_slot,
               provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id,
               NULL AS quality, NULL AS codec, NULL AS bitrate, NULL AS sample_rate, NULL AS bit_depth, NULL AS channels, Added AS created_at
        FROM MetadataFiles

        UNION ALL

        SELECT id + 20000000 AS id, artist_id AS artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id, COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
               canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
               NULL AS release_group_id, NULL AS album_edition_id,
               file_path AS file_path, relative_path AS relative_path, library_root AS library_root, file_type AS file_type, extension AS extension, library_slot AS library_slot,
               provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id,
               NULL AS quality, NULL AS codec, NULL AS bitrate, NULL AS sample_rate, NULL AS bit_depth, NULL AS channels, Added AS created_at
        FROM ExtraFiles

        UNION ALL

        SELECT id + 30000000 AS id, artist_id AS artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id, COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
               canonical_artist_mbid AS canonical_artist_mbid, canonical_release_group_mbid AS canonical_release_group_mbid, canonical_release_mbid AS canonical_release_mbid, canonical_track_mbid AS canonical_track_mbid, canonical_recording_mbid AS canonical_recording_mbid,
               NULL AS release_group_id, NULL AS album_edition_id,
               file_path AS file_path, relative_path AS relative_path, library_root AS library_root, 'lyrics' AS file_type, extension AS extension, library_slot AS library_slot,
               provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id,
               Quality AS quality, NULL AS codec, NULL AS bitrate, NULL AS sample_rate, NULL AS bit_depth, NULL AS channels, Added AS created_at
        FROM LyricFiles
      ) lf
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY lf.created_at DESC
      ${options.limit == null ? "" : "LIMIT ?"}
    `;
    if (options.limit != null) params.push(options.limit);

    return db.prepare(sql).all(...params) as RenameLibraryFileRow[];
  }

  private static getRenameCandidateCount(options: RenameScopeOptions = {}, mediaOnly = false): number {
    const { where, params } = buildRenameFilters(options);
    if (mediaOnly) {
      where.push(`lf.file_type IN (${MEDIA_RENAME_FILE_TYPES.map(() => "?").join(",")})`);
      params.push(...MEDIA_RENAME_FILE_TYPES);
    }
    const sql = `
      SELECT COUNT(*) AS count
      FROM (
        SELECT artist_metadata_id AS artist_metadata_id, canonical_release_group_mbid, canonical_release_mbid, release_group_id, album_edition_id, provider_entity_type, provider_id, library_root, file_type
        FROM TrackFiles

        UNION ALL

        SELECT artist_id AS artist_metadata_id, canonical_release_group_mbid, canonical_release_mbid, NULL AS release_group_id, NULL AS album_edition_id, provider_entity_type, provider_id, library_root, file_type
        FROM MetadataFiles

        UNION ALL

        SELECT artist_id AS artist_metadata_id, canonical_release_group_mbid, canonical_release_mbid, NULL AS release_group_id, NULL AS album_edition_id, provider_entity_type, provider_id, library_root, file_type
        FROM ExtraFiles

        UNION ALL

        SELECT artist_id AS artist_metadata_id, canonical_release_group_mbid, canonical_release_mbid, NULL AS release_group_id, NULL AS album_edition_id, provider_entity_type, provider_id, library_root, 'lyrics' AS file_type
        FROM LyricFiles
      ) lf
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    `;

    const row = db.prepare(sql).get(...params) as { count?: number } | undefined;
    return Number(row?.count || 0);
  }

  private static evaluateRenameRows(
    rows: RenameLibraryFileRow[],
    options: { persist?: boolean } = {},
  ): RenamePreviewItem[] {
    const persist = options.persist === true;
    const updates: Array<{ id: number; expectedPath: string | null; needsRename: number }> = [];
    const relativePathUpdates: Array<{ id: number; relativePath: string; libraryRoot: string }> = [];

    // Lidarr-style: conflict detection for a preview page is in-memory over the
    // candidate set first, then one indexed DB probe — not N prepares + FS stats.
    const expectedOccupants = new Map<string, number>();
    for (const row of rows) {
      const resolvedFilePath = currentRenamePath(row.file_path);
      expectedOccupants.set(normalizeResolvedPath(resolvedFilePath), row.id);
    }

    // One read cache for the whole row batch so the shared artist row + album
    // metadata are resolved once, not once per row (Lidarr "load once, reuse"),
    // including selected-release hybrid track remaps.
    const pathCache = createExpectedPathCache();
    preloadExpectedPathIdentities(rows, pathCache);
    const evaluated = rows.map((row) => {
      const resolvedFilePath = currentRenamePath(row.file_path);
      // Preview is DB/path computation only (Lidarr). Disk existence is checked on Apply.
      const { expectedPath, reason } = LibraryFilesService.computeExpectedPath(row, pathCache);
      return { row, resolvedFilePath, expectedPath, reason };
    });

    // Load current/expected destination owners once per table. The previous
    // implementation ran two SELECTs for every preview row.
    const expectedPathsByTable = new Map<RenameTableName, Map<string, string>>();
    for (const { row, resolvedFilePath, expectedPath } of evaluated) {
      if (!expectedPath || normalizeResolvedPath(expectedPath) === normalizeResolvedPath(resolvedFilePath)) {
        continue;
      }
      const tableName = decodeSyntheticId(row.id).tableName;
      const paths = expectedPathsByTable.get(tableName) ?? new Map<string, string>();
      paths.set(normalizeResolvedPath(expectedPath), expectedPath);
      expectedPathsByTable.set(tableName, paths);
    }

    const conflictOwnersByTable = new Map<RenameTableName, Map<string, Set<number>>>();
    for (const [tableName, pathMap] of expectedPathsByTable) {
      const ownerMap = new Map<string, Set<number>>();
      const paths = Array.from(pathMap.values());
      const idCol = tableIdColumn(tableName);
      for (let i = 0; i < paths.length; i += 400) {
        const chunk = paths.slice(i, i + 400);
        const marks = chunk.map(() => "?").join(",");
        const owners = db.prepare(`
          SELECT ${idCol} AS id, file_path, expected_path
          FROM ${tableName}
          WHERE file_path IN (${marks})
             OR expected_path IN (${marks})
        `).all(...chunk, ...chunk) as Array<{
          id: number;
          file_path?: string | null;
          expected_path?: string | null;
        }>;
        for (const owner of owners) {
          for (const candidatePath of [owner.file_path, owner.expected_path]) {
            if (!candidatePath) continue;
            const key = normalizeResolvedPath(candidatePath);
            if (!pathMap.has(key)) continue;
            const ids = ownerMap.get(key) ?? new Set<number>();
            ids.add(Number(owner.id));
            ownerMap.set(key, ids);
          }
        }
      }
      conflictOwnersByTable.set(tableName, ownerMap);
    }

    const movesAway = new Set(evaluated
      .filter(({ resolvedFilePath, expectedPath }) => expectedPath && !renamePathsMatch(resolvedFilePath, expectedPath))
      .map(({ row }) => row.id));
    const results: RenamePreviewItem[] = evaluated.map(({ row, resolvedFilePath, expectedPath, reason }) => {
      const missing = false;
      const needsRename = Boolean(expectedPath) && !renamePathsMatch(resolvedFilePath, expectedPath);

      let conflict = false;
      let verifyDuplicate = false;
      const dropDuplicate = false;
      let conflictMessage: string | undefined;
      let duplicateResolution: DuplicateResolution | null = null;
      if (expectedPath && needsRename) {
        const decoded = decodeSyntheticId(row.id);
        const tableName = decoded.tableName;
        const normalizedExpected = normalizeResolvedPath(expectedPath);
        const isCaseOnlySelf = pathsDifferOnlyByCase(resolvedFilePath, expectedPath) && sameDirectoryEntry(resolvedFilePath, expectedPath);
        const pageOccupantId = expectedOccupants.get(normalizedExpected);
        const pageConflict = !isCaseOnlySelf && pageOccupantId != null && pageOccupantId !== row.id && !movesAway.has(pageOccupantId);
        const dbConflict = !isCaseOnlySelf && Array.from(
          conflictOwnersByTable.get(tableName)?.get(normalizedExpected) ?? [],
        ).some((ownerId) => ownerId !== decoded.id && !movesAway.has(encodeSyntheticId(ownerId, tableName)));

        const hasCollision = pageConflict || dbConflict;
        if (hasCollision) {
          conflict = true;
          conflictMessage = `Another library file already uses or targets ${expectedPath}. Apply preserves different files and removes a sidecar duplicate only after verifying identical contents.`;
          if (tableName === "TrackFiles") {
            const occupant = db.prepare("SELECT id FROM TrackFiles WHERE file_path=?").get(expectedPath) as { id: number } | undefined;
            verifyDuplicate = Boolean(occupant && audioDuplicateCandidate(decoded.id, occupant.id, resolvedFilePath, expectedPath));
            if (verifyDuplicate) conflictMessage = `Possible duplicate of ${expectedPath}. Apply verifies the audio and keeps the destination only if both files are identical audio from the same edition. Otherwise both files are preserved.`;
            duplicateResolution = planTrackPathCollision(decoded.id, expectedPath);
            if (duplicateResolution) conflictMessage = describeDuplicateResolution(duplicateResolution, decoded.id, expectedPath);
          }
        }
      }

      if (persist) {
        updates.push({ id: row.id, expectedPath, needsRename: needsRename ? 1 : 0 });

        try {
          const root = resolveLibraryRootPath(null, resolvedFilePath)
            || resolveLibraryRootPath(row.library_root, resolvedFilePath);
          if (root) {
            relativePathUpdates.push({
              id: row.id,
              relativePath: path.relative(root, resolvedFilePath),
              libraryRoot: root,
            });
          }
        } catch {
          // Ignore relative path drift until the next successful scan.
        }
      }

      return {
        id: row.id,
        file_type: row.file_type,
        library_root: row.library_root || "",
        artist_metadata_id: row.artist_metadata_id,
        album_id: row.album_id,
        media_id: row.media_id,
        file_path: resolvedFilePath,
        expected_path: expectedPath,
        needs_rename: needsRename && !dropDuplicate,
        conflict,
        verify_duplicate: verifyDuplicate || undefined,
        drop_duplicate: dropDuplicate || undefined,
        missing,
        reason,
        conflict_message: conflictMessage,
        duplicate_resolution: duplicateResolution ?? undefined,
      };
    });

    if (persist) {
      db.transaction(() => {
        for (const row of updates) {
          const decoded = decodeSyntheticId(row.id);
          const idCol = tableIdColumn(decoded.tableName);

          db.prepare(`
            UPDATE ${decoded.tableName}
            SET expected_path = ?,
                needs_rename = ?
            WHERE ${idCol} = ?
          `).run(row.expectedPath, row.needsRename, decoded.id);
        }

        for (const row of relativePathUpdates) {
          const decoded = decodeSyntheticId(row.id);
          const idCol = tableIdColumn(decoded.tableName);

          db.prepare(`
            UPDATE ${decoded.tableName}
            SET relative_path = ?,
                library_root = ?
            WHERE ${idCol} = ?
          `).run(row.relativePath, row.libraryRoot, decoded.id);
        }
      })();
    }

    return results;
  }

  /** The stored flag means the absolute paths differ. A relative_path never equals an absolute expected_path. */
  static clearStaleRenameFlags(): number {
    let cleared = 0;
    for (const table of ["TrackFiles", "MetadataFiles", "ExtraFiles", "LyricFiles"] as const) {
      const result = db.prepare(`
        UPDATE ${table}
        SET needs_rename = 0
        WHERE needs_rename = 1
          AND expected_path IS NOT NULL
          AND file_path = expected_path
      `).run();
      cleared += result.changes;
    }
    return cleared;
  }

  static getRenamePreviews(options: RenameScopeOptions): RenamePreviewItem[] {
    // Preview lists media files only; their extras co-move silently on apply.
    return this.evaluateRenameRows(this.getRenameRows(options, true), { persist: false });
  }

  /** Every file in scope that needs a decision. Files that are in place are left out. */
  static getRenameActions(options: RenameScopeOptions): RenamePreviewItem[] {
    return this.getRenamePreviews(options)
      .filter((item) => item.missing || item.conflict || item.needs_rename || item.drop_duplicate);
  }

  static getRenameStatus(options: RenameScopeOptions = {}, sampleLimit = 10): RenameStatusSummary {
    const total = this.getRenameCandidateCount(options, true);
    const scanLimit = Math.max(1, Math.min(1000, options.limit ?? 25));
    const results = this.evaluateRenameRows(this.getRenameRows({ ...options, limit: scanLimit }, true), { persist: false });
    return buildRenameStatusSummary(total, results, sampleLimit);
  }

  /**
   * Lidarr's ExtraService.MoveFilesAfterRename: track-scoped extras (lyrics, per-track
   * metadata/images) follow their audio file. Given the media TrackFiles ids being
   * renamed, add the synthetic ids of every extra linked via track_file_id so an
   * id-based apply co-moves them — the media-only preview never listed them, so without
   * this they would be orphaned with stale names. Folder-scoped sidecars (cover.jpg /
   * folder.jpg / artist.nfo — null track_file_id) are handled by the by-query sidecar
   * reconciliation instead. Idempotent: extras already in `ids` are de-duplicated.
   */
  private static expandWithLinkedExtras(ids: number[]): number[] {
    const trackFileIds = ids
      .map((id) => decodeSyntheticId(id))
      .filter((decoded) => decoded.tableName === "TrackFiles")
      .map((decoded) => decoded.id);
    if (trackFileIds.length === 0) {
      return ids;
    }

    const expanded = new Set<number>(ids);
    const extraTables: Array<Exclude<RenameTableName, "TrackFiles">> = ["MetadataFiles", "ExtraFiles", "LyricFiles"];
    for (const table of extraTables) {
      const linked = db.prepare(
        `SELECT id FROM ${table} WHERE track_file_id IN (SELECT value FROM json_each(?))`,
      ).all(JSON.stringify(trackFileIds)) as Array<{ id: number }>;
      for (const row of linked) {
        expanded.add(encodeSyntheticId(row.id, table));
      }
    }
    return [...expanded];
  }

  static getRenameWorkIds(options: RenameScopeOptions = {}): number[] {
    // Same decision as executeRenameFilesByQuery: a path that already matches
    // is not a work item. The command used to settle every file, including
    // the ones with nothing to move. Track-linked extras are omitted when
    // their audio file is in the same plan: that apply already co-moves them,
    // and a second work item then fails the identity check.
    const ids = this.evaluateRenameRows(this.getRenameRows(options), { persist: false })
      .filter((item) => item.needs_rename || item.drop_duplicate)
      .map((item) => item.id);
    const trackIds = ids
      .map((id) => decodeSyntheticId(id))
      .filter((decoded) => decoded.tableName === "TrackFiles")
      .map((decoded) => decoded.id);
    const covered = new Set<number>();
    if (trackIds.length > 0) {
      const extraTables: Array<Exclude<RenameTableName, "TrackFiles">> = ["MetadataFiles", "ExtraFiles", "LyricFiles"];
      for (const table of extraTables) {
        const linked = db.prepare(
          `SELECT id FROM ${table} WHERE track_file_id IN (SELECT value FROM json_each(?))`,
        ).all(JSON.stringify(trackIds)) as Array<{ id: number }>;
        for (const row of linked) covered.add(encodeSyntheticId(row.id, table));
      }
    }
    return ids
      .filter((id) => !covered.has(id))
      .sort((left, right) => {
        const leftTrack = decodeSyntheticId(left).tableName === "TrackFiles" ? 0 : 1;
        const rightTrack = decodeSyntheticId(right).tableName === "TrackFiles" ? 0 : 1;
        return leftTrack - rightTrack || left - right;
      });
  }

  /**
   * Resolve duplicate track files in scope (one file per track per library)
   * without renaming anything else. Returns what was deleted or unmapped.
   */
  static async resolveDuplicateTrackFiles(options: RenameScopeOptions = {}): Promise<DuplicateApplyResult & { plans: DuplicateResolution[] }> {
    const plans = this.evaluateRenameRows(this.getRenameRows(options, true), { persist: false })
      .map((item) => item.duplicate_resolution)
      .filter((plan): plan is DuplicateResolution => Boolean(plan));
    return { ...await applyDuplicateResolutions(plans), plans };
  }

  /** Fetch MusicBrainz aliases for in-scope artists whose non-Latin name was never alias-synced. */
  private static async syncPendingArtistAliases(options: RenameScopeOptions): Promise<void> {
    const rows = this.getRenameRows(options, true);
    const pending = new Set<string>();
    for (const artistId of new Set(rows.map((row) => String(row.artist_metadata_id)))) {
      const identity = loadArtistMetadataIdentity(artistId);
      if (identity?.mbid && artistLocaleAliasesPending(identity.mbid, String(identity.name || ""))) {
        pending.add(String(identity.mbid));
      }
    }
    if (pending.size === 0) return;
    try {
      const { TrackArtistCreditSync } = await import("../metadata/track-artist-credit-sync.js");
      const { catalogProviderRegistry } = await import("../catalog/index.js");
      await TrackArtistCreditSync.syncArtistLocaleAliases([...pending], catalogProviderRegistry.getActive());
    } catch (error) {
      console.warn(`[Rename] Artist alias sync skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  static async executeRenameFilesByQuery(options: RenameScopeOptions = {}): Promise<RenameApplyResult> {
    await this.syncPendingArtistAliases(options);
    await this.resolveDuplicateTrackFiles(options);
    const ids = this.evaluateRenameRows(this.getRenameRows(options), { persist: false })
      .filter((item) => item.needs_rename || item.drop_duplicate)
      .map((item) => item.id);

    return this.executeRenameFiles(ids);
  }

  static async executeRenameFiles(
    ids: number[],
  ): Promise<RenameApplyResult> {
    const result: RenameApplyResult = { renamed: 0, skipped: 0, conflicts: 0, missing: 0, cleanedDirectories: 0, errors: [] };
    if (!ids || ids.length === 0) {
      return result;
    }

    // Co-move track-linked extras so a media-only selection never orphans lyrics/nfo.
    const effectiveIds = this.expandWithLinkedExtras(ids);

    const loadRow = (syntheticId: number): RenameLibraryFileRow | null => {
      const decoded = decodeSyntheticId(syntheticId);
      if (decoded.tableName === "TrackFiles") {
        const row = db.prepare(`
          SELECT id, artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id, provider_id AS media_id,
                 canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
                 release_group_id, album_edition_id,
                 file_path, relative_path, library_root, file_type, extension, library_slot,
                 provider, provider_entity_type, provider_id,
                 quality, codec, bitrate, sample_rate, bit_depth, channels
          FROM TrackFiles
          WHERE id = ?
        `).get(decoded.id) as RenameLibraryFileRow | undefined;
        if (row) return { ...row, id: syntheticId };
      } else if (decoded.tableName === "MetadataFiles") {
        const row = db.prepare(`
          SELECT id AS id, artist_id AS artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
                 ${METADATA_FILE_MEDIA_ID_SQL} AS media_id,
                 canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
                 file_path AS file_path, relative_path AS relative_path, library_root AS library_root, file_type AS file_type, extension AS extension, library_slot AS library_slot,
                 provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id,
                 NULL AS quality, NULL AS codec, NULL AS bitrate, NULL AS sample_rate, NULL AS bit_depth, NULL AS channels
          FROM MetadataFiles
          WHERE id = ?
        `).get(decoded.id) as RenameLibraryFileRow | undefined;
        if (row) return { ...row, id: syntheticId };
      } else if (decoded.tableName === "ExtraFiles") {
        const row = db.prepare(`
          SELECT id AS id, artist_id AS artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id, COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
                 canonical_artist_mbid, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid,
                 file_path AS file_path, relative_path AS relative_path, library_root AS library_root, file_type AS file_type, extension AS extension, library_slot AS library_slot,
                 provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id,
                 NULL AS quality, NULL AS codec, NULL AS bitrate, NULL AS sample_rate, NULL AS bit_depth, NULL AS channels
          FROM ExtraFiles
          WHERE id = ?
        `).get(decoded.id) as RenameLibraryFileRow | undefined;
        if (row) return { ...row, id: syntheticId };
      } else if (decoded.tableName === "LyricFiles") {
        const row = db.prepare(`
          SELECT id AS id, artist_id AS artist_metadata_id, COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id, COALESCE(canonical_track_mbid, canonical_recording_mbid, provider_id) AS media_id,
                 canonical_artist_mbid AS canonical_artist_mbid, canonical_release_group_mbid AS canonical_release_group_mbid, canonical_release_mbid AS canonical_release_mbid, canonical_track_mbid AS canonical_track_mbid, canonical_recording_mbid AS canonical_recording_mbid,
                 file_path AS file_path, relative_path AS relative_path, library_root AS library_root, 'lyrics' AS file_type, extension AS extension, library_slot AS library_slot,
                 provider AS provider, provider_entity_type AS provider_entity_type, provider_id AS provider_id,
                 Quality AS quality, NULL AS codec, NULL AS bitrate, NULL AS sample_rate, NULL AS bit_depth, NULL AS channels
          FROM LyricFiles
          WHERE id = ?
        `).get(decoded.id) as RenameLibraryFileRow | undefined;
        if (row) return { ...row, id: syntheticId };
      }
      return null;
    };
    const rows = effectiveIds.map(loadRow).filter((row): row is RenameLibraryFileRow => row != null);

    const rowMap = new Map(rows.map((row) => [row.id, row]));
    const pathCache = createExpectedPathCache();
    preloadExpectedPathIdentities(rows, pathCache);

    const fileEvents: RenameFileEvent[] = [];
    const visited = new Set<number>();
    const storedPath = (row: RenameLibraryFileRow) => resolveStoredLibraryPath({
      filePath: row.file_path, libraryRoot: row.library_root, relativePath: row.relative_path,
    });
    const ownerOf = (file: string, tableName: RenameTableName): number | null => {
      const owner = db.prepare(`SELECT ${tableIdColumn(tableName)} AS id FROM ${tableName} WHERE file_path = ?`).get(file) as { id: number } | undefined;
      return owner ? encodeSyntheticId(owner.id, tableName) : null;
    };
    /** Whether this file moves on by itself, so its place comes free. Follows a chain of songs, also when it closes. */
    const movesOn = (id: number, chain: Set<number>): boolean => {
      if (chain.has(id)) return true;
      if (visited.has(id)) return false;
      const row = rowMap.get(id) ?? loadRow(id);
      if (!row) return false;
      if (!rowMap.has(id)) preloadExpectedPathIdentities([row], pathCache);
      rowMap.set(id, row);
      const target = LibraryFilesService.computeExpectedPath(row, pathCache).expectedPath;
      if (!target || renamePathsMatch(storedPath(row), target)) return false;
      if (!fs.existsSync(target)) return true;
      const next = ownerOf(target, decodeSyntheticId(id).tableName);
      return next != null && movesOn(next, chain.add(id));
    };
    /** A renumbered edition: the song at this path belongs elsewhere. It waits beside it until its own turn. */
    const stepAside = async (id: number): Promise<void> => {
      const row = rowMap.get(id)!;
      const { id: rowId, tableName } = decodeSyntheticId(id);
      const from = storedPath(row);
      const parked = path.join(path.dirname(from), `moving-${rowId}${path.extname(from)}`);
      const intent = await FileMutationJournal.prepare(tableName, rowId, row.file_path, from, parked);
      try {
        await FileMutationJournal.move(intent);
        const root = resolveLibraryRootPath(null, parked) || resolveLibraryRootPath(row.library_root, from) || path.dirname(parked);
        const relativePath = path.relative(root, parked);
        await commitRenameRecords([{
          sql: `UPDATE ${tableName} SET file_path = ?, relative_path = ?, expected_path = ?, needs_rename = 1 WHERE ${tableIdColumn(tableName)} = ?`,
          args: [parked, relativePath, LibraryFilesService.computeExpectedPath(row, pathCache).expectedPath, rowId],
        }], [], intent);
        Object.assign(row, { file_path: parked, relative_path: relativePath });
      } finally {
        try { await FileMutationJournal.recoverOne(intent); }
        finally { FileMutationJournal.releaseLiveOwner(intent); }
      }
      effectiveIds.push(...this.expandWithLinkedExtras([id]).filter((next) => !effectiveIds.includes(next)));
    };

    for (const id of effectiveIds) {
      visited.add(id);
      const dbUpdates: Array<{ sql: string; args: unknown[] }> = [];
      const historyEvents: Array<Parameters<typeof recordHistoryEvent>[0]> = [];
      let pendingIntent: string | null = null;
      try {
        const row = rowMap.get(id) ?? loadRow(id);
        if (!row) {
          result.skipped++;
          continue;
        }

        const resolvedFilePath = resolveStoredLibraryPath({
          filePath: row.file_path,
          libraryRoot: row.library_root,
          relativePath: row.relative_path,
        });

        if (!fs.existsSync(resolvedFilePath)) {
          result.missing++;
          continue;
        }

        const { expectedPath } = LibraryFilesService.computeExpectedPath(row, pathCache);
        if (!expectedPath) {
          result.skipped++;
          continue;
        }

        const decoded = decodeSyntheticId(id);
        const tableName = decoded.tableName;
        const idCol = tableIdColumn(tableName);
        const renameMeta = {
          role: "rename" as const,
          commandId: currentDiskAdmissionCommandId(),
          reason: "rename file",
        };
        const renameFolders = [path.dirname(resolvedFilePath), path.dirname(expectedPath)];
        const removeEmptySourceFolders = () => {
          const sourceRoot = resolveLibraryRootPath(row.library_root, resolvedFilePath);
          if (sourceRoot) result.cleanedDirectories += removeEmptyParents(path.dirname(resolvedFilePath), sourceRoot);
        };

        // Checked before the same-path skip. Windows comparison folds case, so
        // a case-only difference would otherwise be stored and never renamed.
        if (resolvedFilePath !== expectedPath
          && pathsDifferOnlyByCase(resolvedFilePath, expectedPath)
          && sameDirectoryEntry(resolvedFilePath, expectedPath)) {
          await withAlbumFolders(renameFolders, renameMeta, async () => {
            // A case-insensitive mount already has one directory entry. A second
            // row that stores the canonical spelling owns that path. Updating this
            // row onto it fails the unique index, so drop the stale registration
            // and keep the file.
            const occupant = db.prepare(`
              SELECT ${idCol} AS id
              FROM ${tableName}
              WHERE ${idCol} != ? AND file_path = ?
            `).get(decoded.id, expectedPath) as { id: number } | undefined;
            const stats = await withHddIoPermit(renameMeta, () => withMediaFileLocks(
              [resolvedFilePath, expectedPath],
              async () => {
                renameToCanonicalCase(resolvedFilePath, expectedPath);
                libraryFoldersChanged(path.dirname(expectedPath));
                return occupant ? null : fs.statSync(expectedPath);
              },
            ));
            if (occupant) {
              if (tableName === "MetadataFiles") {
                dbUpdates.push({
                  sql: `UPDATE ArtworkLibraryLinks
                    SET metadata_file_id = ?
                    WHERE metadata_file_id = ?
                      AND NOT EXISTS (
                        SELECT 1 FROM ArtworkLibraryLinks keeper
                        WHERE keeper.metadata_file_id = ?
                          AND keeper.cover_entity = ArtworkLibraryLinks.cover_entity
                          AND keeper.entity_id = ArtworkLibraryLinks.entity_id
                          AND keeper.cover_type = ArtworkLibraryLinks.cover_type
                          AND keeper.file_path = ArtworkLibraryLinks.file_path
                      )`,
                  args: [occupant.id, decoded.id, occupant.id],
                });
              }
              dbUpdates.push({
                sql: `DELETE FROM ${tableName} WHERE ${idCol} = ?`,
                args: [decoded.id],
              });
              historyEvents.push({
                artistId: row.artist_metadata_id,
                albumId: row.album_id,
                mediaId: row.media_id,
                libraryFileId: row.id,
                eventType: HISTORY_EVENT_TYPES.TrackFileRenamed,
                data: { fromPath: resolvedFilePath, toPath: expectedPath, fileType: row.file_type, reason: "case-only-duplicate" },
              });
              await commitRenameRecords(dbUpdates, historyEvents);
              result.renamed++;
              return;
            }
            const root = resolveLibraryRootPath(null, expectedPath)
              || resolveLibraryRootPath(row.library_root, resolvedFilePath)
              || path.dirname(expectedPath);
            const relativePath = root ? path.relative(root, expectedPath) : path.basename(expectedPath);
            const extension = path.extname(expectedPath).replace(".", "");
            if (tableName === "TrackFiles") {
              dbUpdates.push({
                sql: `UPDATE TrackFiles
                  SET file_path = ?, relative_path = ?, library_root = ?, filename = ?, extension = ?,
                      expected_path = ?, needs_rename = 0, modified_at = ?, verified_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
                args: [expectedPath, relativePath, root, path.basename(expectedPath), extension, expectedPath, stats!.mtime.toISOString(), decoded.id],
              });
            } else {
              dbUpdates.push({
                sql: `UPDATE ${tableName}
                  SET file_path = ?, relative_path = ?, library_root = ?, extension = ?,
                      expected_path = ?, needs_rename = 0, last_updated = CURRENT_TIMESTAMP
                  WHERE ${idCol} = ?`,
                args: [expectedPath, relativePath, root, extension, expectedPath, decoded.id],
              });
            }
            historyEvents.push({
              artistId: row.artist_metadata_id,
              albumId: row.album_id,
              mediaId: row.media_id,
              libraryFileId: row.id,
              eventType: HISTORY_EVENT_TYPES.TrackFileRenamed,
              data: { fromPath: resolvedFilePath, toPath: expectedPath, fileType: row.file_type, reason: "case-only" },
            });
            await commitRenameRecords(dbUpdates, historyEvents);
            result.renamed++;
          });
          continue;
        }

        const samePath = normalizeResolvedPath(expectedPath) === normalizeResolvedPath(resolvedFilePath);
        if (samePath) {
          dbUpdates.push({
            sql: `UPDATE ${tableName} SET expected_path = ?, needs_rename = 0, ${tableTouchedAtColumn(tableName)} WHERE ${idCol} = ?`,
            args: [expectedPath, decoded.id],
          });
          await commitRenameRecords(dbUpdates, historyEvents);
          result.skipped++;
          continue;
        }

        // Acquire folder admission outside the journal move so lock order
        // stays albumFolderLock -> hddIoPermit -> mediaFileLock (never inverted).
        await withAlbumFolders(renameFolders, renameMeta, async () => {
        try {
        const occupantId = fs.existsSync(expectedPath) ? ownerOf(expectedPath, tableName) : null;
        if (occupantId != null && occupantId !== id && movesOn(occupantId, new Set([id]))) await stepAside(occupantId);

        const dbConflict = db.prepare(`
          SELECT ${idCol} AS id
          FROM ${tableName}
          WHERE ${idCol} != ?
            AND (file_path = ? OR expected_path = ?)
          LIMIT 1
        `).get(decoded.id, expectedPath, expectedPath) as { id: number } | undefined;

        const fsConflict = fs.existsSync(expectedPath);
        if (dbConflict || fsConflict) {
          // Merged-root sidecar dedup: when library roots are combined,
          // artist/album-scoped sidecars (artist.nfo, folder.jpg, cover.jpg)
          // from the previously separate roots map to one target path. The
          // destination already holds the same logical artifact, so drop the
          // source duplicate instead of reporting an unresolvable conflict.
          let duplicateOfSameScope = false;
          if (isScopedSidecar(row)) {
            if (dbConflict) {
              const occupant = db.prepare(`
                SELECT artist_id AS artist_metadata_id,
                       COALESCE(canonical_release_group_mbid, canonical_release_mbid) AS album_id,
                       ${METADATA_FILE_MEDIA_ID_SQL} AS media_id,
                       file_type
                FROM ${tableName}
                WHERE ${idCol} = ?
              `).get(dbConflict.id) as {
                artist_metadata_id?: string | number | null;
                album_id?: string | number | null;
                media_id?: string | number | null;
                file_type?: string | null;
              } | undefined;
              duplicateOfSameScope = isSameScopeSidecarOccupant(row, occupant);
            } else {
              // The canonical sidecar path identifies the scope. Contents must
              // still agree below; an alternate cover/NFO is not disposable.
              duplicateOfSameScope = true;
            }
          } else if (row.file_type === "lyrics" && tableName === "LyricFiles") {
            // A shared stem is only a potential duplicate, not proof of equal lyrics.
            if (dbConflict) {
              const source = db.prepare("SELECT track_file_id FROM LyricFiles WHERE id = ?")
                .get(decoded.id) as { track_file_id: number | null };
              const occupant = db.prepare("SELECT track_file_id FROM LyricFiles WHERE id = ?")
                .get(dbConflict.id) as { track_file_id: number | null } | undefined;
              duplicateOfSameScope = source.track_file_id != null && source.track_file_id === occupant?.track_file_id;
            } else {
              duplicateOfSameScope = true;
            }
          }

          const audioProof = tableName === "TrackFiles" && dbConflict && fsConflict
            ? await proveAudioDuplicate(decoded.id, dbConflict.id, resolvedFilePath, expectedPath) : null;
          const staysWithAudio = tableName !== "TrackFiles"
            && LibraryFilesService.directoryHasTrackedMedia(path.dirname(row.file_path), true);
          const bytesMatch = tableName !== "TrackFiles" && fsConflict
            ? await sidecarContentsMatch(resolvedFilePath, expectedPath)
            : false;
          // A cover left in an empty edition folder is the same bytes as the
          // cover already beside the audio, even when the row still names the
          // old edition. Different lyric text is not deleted here.
          const identicalLeftover = tableName !== "TrackFiles" && fsConflict && !staysWithAudio && bytesMatch;
          // The app writes an nfo from the catalogue, so the one beside the audio replaces it.
          const outdatedNfo = tableName === "MetadataFiles" && row.file_type === "nfo" && isScopedSidecar(row)
            && fsConflict && !staysWithAudio;
          if (audioProof || (duplicateOfSameScope && fsConflict && bytesMatch) || identicalLeftover || outdatedNfo) {
            pendingIntent = await FileMutationJournal.prepare(tableName, decoded.id, row.file_path, resolvedFilePath, null);
            const stagedPath = await FileMutationJournal.move(pendingIntent);
            // Admission may have yielded since the first comparison. Verify the
            // actual staged bytes and retain witnesses through the DB commit.
            if (audioProof) audioProof.assertUnchanged(stagedPath);
            else if (!outdatedNfo && !await sidecarContentsMatch(stagedPath, expectedPath)) {
              throw new Error("Duplicate sidecar changed before deletion; preserving the source");
            }
            const stagedIdentity = sidecarFileIdentity(stagedPath);
            const destinationIdentity = sidecarFileIdentity(expectedPath);
            if (audioProof) {
              // Preserve exact extra-file identities and all their library links.
              // The expanded rename selection will move these sidecars afterward.
              for (const extraTable of ["MetadataFiles", "LyricFiles", "ExtraFiles"]) {
                dbUpdates.push({ sql: `UPDATE ${extraTable} SET track_file_id = ? WHERE track_file_id = ?`,
                  args: [audioProof.retainedId, decoded.id] });
              }
              dbUpdates.push({ sql: "UPDATE TrackFiles SET expected_path = ?, needs_rename = 0 WHERE id = ?",
                args: [expectedPath, audioProof.retainedId] });
            }
            dbUpdates.push({
              sql: `DELETE FROM ${tableName} WHERE ${idCol} = ?`,
              args: [decoded.id],
            });
            historyEvents.push({
              artistId: row.artist_metadata_id,
              albumId: row.album_id,
              mediaId: row.media_id,
              libraryFileId: row.id,
              eventType: HISTORY_EVENT_TYPES.TrackFileDeleted,
              data: {
                deletedPath: resolvedFilePath,
                replacementPath: expectedPath,
                fileType: row.file_type,
                retainedFileId: audioProof?.retainedId,
                reason: audioProof ? "verified-same-edition-audio-duplicate" : row.file_type === "lyrics"
                  ? "lyric-sidecar-duplicate"
                  : "merged-root-sidecar-duplicate",
              },
            });
            await commitRenameRecords(dbUpdates, historyEvents, pendingIntent, () => {
              audioProof?.assertUnchanged(stagedPath);
              if (sidecarFileIdentity(stagedPath) !== stagedIdentity
                || sidecarFileIdentity(expectedPath) !== destinationIdentity) {
                throw new Error("Duplicate sidecar changed before commit; preserving the source");
              }
            });
            result.renamed++;
            await FileMutationJournal.recoverOne(pendingIntent!);
            FileMutationJournal.releaseLiveOwner(pendingIntent!);
            pendingIntent = null;
            removeEmptySourceFolders();
            return;
          }

          // Different lyric text stays. When its old folder no longer has
          // audio, park it beside the kept lyric under a numbered name so the
          // rename can finish without dropping either transcription.
          if (tableName === "LyricFiles" && duplicateOfSameScope && fsConflict
            && !bytesMatch && !staysWithAudio) {
            const extensionWithDot = path.extname(expectedPath);
            const stem = expectedPath.slice(0, -extensionWithDot.length);
            let alternate = "";
            for (let number = 2; number < 20; number++) {
              const candidate = `${stem} (${number})${extensionWithDot}`;
              if (!fs.existsSync(candidate) && !db.prepare("SELECT 1 FROM LyricFiles WHERE file_path = ?").get(candidate)) {
                alternate = candidate;
                break;
              }
            }
            if (alternate) {
              pendingIntent = await FileMutationJournal.prepare(tableName, decoded.id, row.file_path, resolvedFilePath, alternate);
              await FileMutationJournal.move(pendingIntent);
              const root = resolveLibraryRootPath(null, alternate)
                || resolveLibraryRootPath(row.library_root, resolvedFilePath)
                || path.dirname(alternate);
              const relativePath = root ? path.relative(root, alternate) : path.basename(alternate);
              dbUpdates.push({
                sql: `UPDATE LyricFiles
                  SET file_path = ?, relative_path = ?, library_root = ?, extension = ?,
                      expected_path = ?, needs_rename = 0, last_updated = CURRENT_TIMESTAMP
                  WHERE id = ?`,
                args: [alternate, relativePath, root, extensionWithDot.replace(".", ""), alternate, decoded.id],
              });
              historyEvents.push({
                artistId: row.artist_metadata_id,
                albumId: row.album_id,
                mediaId: row.media_id,
                libraryFileId: row.id,
                eventType: HISTORY_EVENT_TYPES.TrackFileRenamed,
                data: { fromPath: resolvedFilePath, toPath: alternate, fileType: row.file_type, reason: "kept-different-lyric" },
              });
              await commitRenameRecords(dbUpdates, historyEvents, pendingIntent);
              result.renamed++;
              await FileMutationJournal.recoverOne(pendingIntent);
              FileMutationJournal.releaseLiveOwner(pendingIntent);
              pendingIntent = null;
              removeEmptySourceFolders();
              return;
            }
          }

          // Audio that would overwrite a different file stays a conflict.
          // A sidecar that still sits with its audio is left there. Moving it
          // would strip the cover or lyrics from the folder the tracks use.
          if (staysWithAudio) {
            dbUpdates.push({
              sql: `UPDATE ${tableName} SET expected_path = ?, needs_rename = 0 WHERE ${idCol} = ?`,
              args: [row.file_path, decoded.id],
            });
            await commitRenameRecords(dbUpdates, historyEvents);
            result.skipped++;
            return;
          }

          dbUpdates.push({
            sql: `UPDATE ${tableName} SET expected_path = ?, needs_rename = 1 WHERE ${idCol} = ?`,
            args: [expectedPath, decoded.id],
          });
          await commitRenameRecords(dbUpdates, historyEvents);
          result.conflicts++;
          return;
        }

        pendingIntent = await FileMutationJournal.prepare(tableName, decoded.id, row.file_path, resolvedFilePath, expectedPath);
        await FileMutationJournal.move(pendingIntent);

        const root = resolveLibraryRootPath(null, expectedPath)
          || resolveLibraryRootPath(row.library_root, resolvedFilePath)
          || path.dirname(expectedPath);
        const relativePath = root ? path.relative(root, expectedPath) : path.basename(expectedPath);
        const filename = path.basename(expectedPath);
        const extension = path.extname(expectedPath).replace(".", "");
        const stats = fs.statSync(expectedPath);

        if (tableName === "TrackFiles") {
          dbUpdates.push({
            sql: `UPDATE TrackFiles
              SET file_path = ?,
                  relative_path = ?,
                  library_root = ?,
                  filename = ?,
                  library_id = COALESCE(?, library_id),
                  extension = ?,
                  expected_path = ?,
                  needs_rename = 0,
                  modified_at = ?,
                  verified_at = CURRENT_TIMESTAMP
              WHERE id = ?`,
            args: [expectedPath, relativePath, root, filename, libraryIdForRoot(root), extension, expectedPath, stats.mtime.toISOString(), decoded.id],
          });
        } else {
          dbUpdates.push({
            sql: `UPDATE ${tableName}
              SET file_path = ?,
                  relative_path = ?,
                  library_root = ?,
                  extension = ?,
                  expected_path = ?,
                  needs_rename = 0,
                  last_updated = CURRENT_TIMESTAMP
              WHERE id = ?`,
            args: [expectedPath, relativePath, root, extension, expectedPath, decoded.id],
          });
        }

        historyEvents.push({
          artistId: row.artist_metadata_id,
          albumId: row.album_id,
          mediaId: row.media_id,
          libraryFileId: row.id,
          eventType: HISTORY_EVENT_TYPES.TrackFileRenamed,
          data: {
            fromPath: resolvedFilePath,
            toPath: expectedPath,
            fileType: row.file_type,
          },
        });
        const fileEvent: RenameFileEvent = {
          libraryFileId: row.id,
          artistId: row.artist_metadata_id,
          albumId: row.album_id,
          mediaId: row.media_id,
          fileType: row.file_type,
          filePath: expectedPath,
          libraryRoot: root,
          previousPath: resolvedFilePath,
        };

        await commitRenameRecords(dbUpdates, historyEvents, pendingIntent);
        fileEvents.push(fileEvent);
        result.renamed++;
        await FileMutationJournal.recoverOne(pendingIntent);
        FileMutationJournal.releaseLiveOwner(pendingIntent);
        pendingIntent = null;
        removeEmptySourceFolders();
        } catch (error) {
          const rollbackErrors: string[] = [];
          if (pendingIntent) {
            try { await FileMutationJournal.recoverOne(pendingIntent); }
            catch (recoveryError) { rollbackErrors.push(recoveryError instanceof Error ? recoveryError.message : String(recoveryError)); }
          }
          const message = error instanceof Error ? error.message : String(error);
          result.errors.push({
            id,
            error: rollbackErrors.length === 0
              ? message
              : `${message}; filesystem rollback failed: ${rollbackErrors.join("; ")}`,
          });
        } finally {
          if (pendingIntent) {
            FileMutationJournal.releaseLiveOwner(pendingIntent);
            pendingIntent = null;
          }
        }
        });
        if (FileMutationJournal.hasPending({ ignoreLiveOwners: true })) break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({ id, error: message });
        if (FileMutationJournal.hasPending({ ignoreLiveOwners: true })) break;
      }
      await yieldRenameLoop();
    }

    for (const event of fileEvents) {
      LibraryFilesService.emitFileUpgraded({
        libraryFileId: event.libraryFileId,
        artistId: event.artistId,
        albumId: event.albumId,
        mediaId: event.mediaId,
        fileType: event.fileType,
        filePath: event.filePath,
        libraryRoot: event.libraryRoot,
        previousPath: event.previousPath,
      });
    }

    return result;
  }

  static async executeRenameArtist(options: { artistId: string }): Promise<RenameApplyResult> {
    return this.executeRenameFilesByQuery({ artistId: options.artistId });
  }

  /**
   * After stereo audio lands on disk, move associated music videos from the
   * separated video library into the inline stereo album folder when
   * `video_folder_layout` is `inline` or `inline_only`. Reuses computeExpectedPath + executeRenameFiles
   * (same gate as Rename: provider_video_for + monitored stereo RG).
   *
   * Scoped to videos linked to the imported audio recordings only — not a
   * library-wide rename. No-op when layout is separated or no links exist.
   */
  static async relocateRelatedInlineVideosForImportedAudio(importedFileIds: number[]): Promise<RenameApplyResult> {
    const empty: RenameApplyResult = {
      renamed: 0,
      skipped: 0,
      conflicts: 0,
      missing: 0,
      cleanedDirectories: 0,
      errors: [],
    };
    if (!importedFileIds?.length) {
      return empty;
    }
    if (!allowsInlineVideoPlacement(Config.getPathConfig().video_folder_layout)) {
      return empty;
    }

    const placeholders = importedFileIds.map(() => "?").join(", ");
    const audioRows = db.prepare(`
      SELECT id, recording_id, canonical_recording_mbid, provider, provider_id
      FROM TrackFiles
      WHERE id IN (${placeholders})
        AND file_type = 'track'
        AND library_slot = 'stereo'
    `).all(...importedFileIds) as Array<{
      id: number;
      recording_id?: number | null;
      canonical_recording_mbid?: string | null;
      provider?: string | null;
      provider_id?: string | null;
    }>;

    const audioRecordingIds = new Set<number>();
    for (const row of audioRows) {
      if (row.recording_id != null) {
        audioRecordingIds.add(Number(row.recording_id));
        continue;
      }
      const recordingMbid = String(row.canonical_recording_mbid || "").trim();
      if (recordingMbid) {
        const byMbid = db.prepare(`
          SELECT id FROM Recordings WHERE mbid = ? AND is_video = 0 LIMIT 1
        `).get(recordingMbid) as { id?: number } | undefined;
        if (byMbid?.id != null) {
          audioRecordingIds.add(Number(byMbid.id));
          continue;
        }
      }
      const providerId = String(row.provider_id || "").trim();
      if (!providerId) continue;
      const provider = String(row.provider || "").trim();
      if (!provider) continue;
      const byOffer = db.prepare(`
        SELECT CASE
          WHEN COUNT(DISTINCT track_match.recording_id) = 1
          THEN MAX(track_match.recording_id)
        END AS recording_id
        FROM ProviderItems provider_track
        JOIN ProviderTrackMatches track_match
          ON track_match.provider_track_item_id = provider_track.id
         AND track_match.match_state = 'accepted'
        WHERE provider_track.provider = ?
          AND provider_track.entity_type = 'track'
          AND provider_track.provider_id = CAST(? AS TEXT)
      `).get(provider, providerId) as { recording_id?: number | null } | undefined;
      if (byOffer?.recording_id != null) {
        audioRecordingIds.add(Number(byOffer.recording_id));
      }
    }

    if (audioRecordingIds.size === 0) {
      return empty;
    }

    const recordingIds = [...audioRecordingIds];
    const recordingPlaceholders = recordingIds.map(() => "?").join(", ");
    const relatedVideoFileIds = (db.prepare(`
      SELECT DISTINCT tf.id AS id
      FROM RecordingRelations rr
      JOIN ProviderVideoMatches video_match
        ON video_match.recording_id = rr.source_recording_id
       AND video_match.match_state = 'accepted'
      JOIN ProviderItems pi
        ON pi.id = video_match.provider_video_item_id
       AND pi.entity_type = 'video'
      JOIN TrackFiles tf
        ON tf.file_type IN ('video', 'video_thumbnail', 'nfo')
       AND (
         tf.recording_id = rr.source_recording_id
         OR (
           tf.provider = pi.provider
           AND tf.provider_entity_type = 'video'
           AND tf.provider_id = pi.provider_id
         )
       )
      WHERE rr.target_recording_id IN (${recordingPlaceholders})
        AND rr.relation_type IN ('provider_video_for', 'music_video_for')
    `).all(...recordingIds) as Array<{ id: number }>).map((row) => Number(row.id));

    if (relatedVideoFileIds.length === 0) {
      return empty;
    }

    return this.executeRenameFiles(relatedVideoFileIds);
  }
}
