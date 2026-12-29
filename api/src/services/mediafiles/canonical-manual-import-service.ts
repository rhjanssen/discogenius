import { withSqliteWriteGate } from "../../database.js";
import type Database from "better-sqlite3";
import type { ManualImportSummary } from "./manual-import-service.js";
import { moveTrackFileToUnmapped } from "./track-file-unmap.js";
import { normalizeResolvedPath, sameDirectoryEntry } from "./path-utils.js";
import {
  verifyAudioFileRecording,
  type RecordingVerificationResult,
  type VerifyAudioFileRecordingParams,
} from "./acoustid-identification-service.js";
import { addArtistOfChosenAlbum } from "../music/library-album-monitoring.js";
import { DAMAGED_FILE_REASON, ensurePlayableAudio } from "./audio-damage.js";
import { clearUserExclusions } from "../music/library-user-decisions.js";
import { removeLibraryFile } from "./recycle-bin.js";

export interface CanonicalManualImportMapping {
  unmappedFileId: number;
  trackId: number;
}

export interface CanonicalManualImportRequest {
  libraryId: number;
  editionId: number;
  mappings: readonly CanonicalManualImportMapping[];
  /**
   * Write the standard tags and cover even when the metadata policy only tags
   * new downloads. Auto-import sets this. Interactive import leaves it unset
   * and follows the policy.
   */
  applyStandardTags?: boolean;
  /** Explicitly override a confident AcoustID recording mismatch on manual import. */
  force?: boolean;
}

type Replaced = {
  id: number;
  filePath: string;
  recordingId: number;
  libraryId: number;
  albumEditionId: number;
  trackId: number;
};

interface CanonicalTrackRow {
  id: number;
  mbid: string;
  title: string;
  recording_id: number;
  recording_mbid: string;
}

interface LibraryRow {
  id: number;
  root_path: string;
}

/**
 * The legacy mover/tagger. `importedFileIds` maps each requested item id to the
 * TrackFiles row it actually created, so this service updates exactly that row.
 * Rediscovering the row by canonical_track_mbid would hit the same canonical
 * track already imported into ANOTHER library.
 */
export type LegacyManualImportResult = ManualImportSummary & {
  /**
   * Required — an importer that reports `imported > 0` must say which rows. The
   * Map form exists only so an importer keyed by numeric unmapped-file id can
   * report without stringifying; it is not permission to omit the result.
   */
  importedFileIds: Record<string, number> | Map<number, number>;
};

export type LegacyManualImporter = (
  items: Array<{ id: number; providerId: string }>,
  options?: {
    libraryRootPath?: string;
    forceCanonicalTags?: boolean;
    onImportedFiles?: (files: Record<string, number>) => void | Promise<void>;
  },
) => Promise<LegacyManualImportResult>;

/**
 * Canonical manual import boundary.
 *
 * The selected Library, Release and Track rows are validated before any
 * filesystem work begins. The legacy file mover/tagger receives exact canonical
 * track MBIDs, then this service attaches schema-41 integer authority to the
 * imported TrackFiles. Unknown-file import is canonical-only: provider
 * provenance belongs exclusively to the provider-download path.
 */
function normalizeForCompare(value: string): string {
  return value.split("\\").join("/").replace(/\/+$/, "").toLowerCase();
}

/** True when `filePath` sits under `rootPath` (both normalized). */
function isUnderLibraryRoot(filePath: string, rootPath: string): boolean {
  const file = normalizeForCompare(String(filePath || ""));
  const root = normalizeForCompare(String(rootPath || ""));
  if (!file || !root) return false;
  return file === root || file.startsWith(`${root}/`);
}

export type CanonicalManualRecordingVerifier = (
  params: VerifyAudioFileRecordingParams,
) => Promise<RecordingVerificationResult>;

export class CanonicalManualImportService {
  constructor(
    private readonly db: Database.Database,
    private readonly importFiles: LegacyManualImporter,
    private readonly verifyRecording: CanonicalManualRecordingVerifier = verifyAudioFileRecording,
    private readonly ensurePlayable: (filePath: string) => Promise<string | null> = ensurePlayableAudio,
  ) {}

  async import(request: CanonicalManualImportRequest): Promise<ManualImportSummary> {
    if (!Number.isInteger(request.libraryId) || request.libraryId <= 0) {
      throw new Error("A valid libraryId is required");
    }
    if (!Number.isInteger(request.editionId) || request.editionId <= 0) {
      throw new Error("A valid editionId is required");
    }
    if (request.mappings.length === 0) {
      throw new Error("At least one canonical file mapping is required");
    }

    const library = this.db.prepare(`
      SELECT id, root_path FROM Libraries WHERE id = ? AND enabled = 1
    `).get(request.libraryId) as LibraryRow | undefined;
    if (!library) throw new Error(`Library ${request.libraryId} is unavailable`);

    const release = this.db.prepare(`
      SELECT edition.id, edition.mbid, edition.release_group_id, album.mbid AS group_mbid
      FROM AlbumEditions edition JOIN Albums album ON album.id = edition.release_group_id WHERE edition.id = ?
    `).get(request.editionId) as { id: number; mbid: string; release_group_id: number; group_mbid: string } | undefined;
    if (!release) throw new Error(`Canonical release ${request.editionId} does not exist`);

    const unmappedIds = new Set<number>();
    const trackIds = new Set<number>();
    for (const mapping of request.mappings) {
      if (Object.prototype.hasOwnProperty.call(mapping, "providerItemId")) {
        throw new Error(
          "Canonical manual import does not accept providerItemId; provider provenance is reserved for provider downloads",
        );
      }
      if (!Number.isInteger(mapping.unmappedFileId) || mapping.unmappedFileId <= 0) {
        throw new Error("Every mapping requires a valid unmappedFileId");
      }
      if (!Number.isInteger(mapping.trackId) || mapping.trackId <= 0) {
        throw new Error("Every mapping requires a valid trackId");
      }
      if (unmappedIds.has(mapping.unmappedFileId)) {
        throw new Error(`Unmapped file ${mapping.unmappedFileId} is assigned more than once`);
      }
      if (trackIds.has(mapping.trackId)) {
        throw new Error(`Canonical track ${mapping.trackId} is assigned more than once`);
      }
      unmappedIds.add(mapping.unmappedFileId);
      trackIds.add(mapping.trackId);
    }

    const getUnmapped = this.db.prepare("SELECT id, file_path, file_size, duration FROM UnmappedFiles WHERE id = ?");
    const getTrack = this.db.prepare(`
      SELECT
        track.id,
        track.mbid,
        track.title,
        track.recording_id,
        recording.mbid AS recording_mbid
      FROM Tracks track
      JOIN Recordings recording ON recording.id = track.recording_id
      WHERE track.id = ?
        AND track.album_edition_id = ?
        AND recording.is_video = 0
    `);
    const trackById = new Map<number, CanonicalTrackRow>();
    const unmappedById = new Map<number, { id: number; file_path: string; file_size: number | null; duration: number | null }>();
    // An import is a sequence of file moves, not one atomic act, and the command
    // queue retries. A mapping whose UnmappedFiles row is gone is one this run
    // (or an interrupted earlier attempt) already consumed — the file was moved
    // and the row deleted. Aborting the batch there made the retry permanently
    // unable to finish what the first attempt started: seven files imported,
    // four left behind, and an error the user reads as "nothing happened".
    // Skip what is already done and import the rest.
    const pending: CanonicalManualImportMapping[] = [];
    let alreadyImported = 0;
    for (const mapping of request.mappings) {
      const unmappedRow = getUnmapped.get(mapping.unmappedFileId) as
        | { id: number; file_path: string; file_size: number | null; duration: number | null }
        | undefined;
      if (!unmappedRow) {
        alreadyImported += 1;
        continue;
      }
      const track = getTrack.get(mapping.trackId, request.editionId) as CanonicalTrackRow | undefined;
      if (!track) {
        throw new Error(
          `Canonical track ${mapping.trackId} is not an audio track on release ${request.editionId}`,
        );
      }
      unmappedById.set(mapping.unmappedFileId, unmappedRow);
      trackById.set(mapping.trackId, track);
      pending.push(mapping);
    }

    if (pending.length === 0) {
      return {
        requested: request.mappings.length,
        imported: 0,
        duplicates: 0,
        skipped: alreadyImported,
        importedFileIds: {},
      };
    }

    const bindImportedFiles = (files: Record<string, number>): void => {
      const fileIds = new Map(Object.entries(files));
      const submitted = new Set(pending.map(mapping => String(mapping.unmappedFileId)));
      if ([...fileIds].some(([key, id]) => !submitted.has(key) || !Number.isSafeInteger(id) || id <= 0)
        || new Set(fileIds.values()).size !== fileIds.size) {
        throw new Error("Importer reported invalid or ambiguous operation file identities");
      }
      const loadReportedFile = this.db.prepare(`
        SELECT id, library_id, file_path FROM TrackFiles WHERE id = ?
      `);
      const updateImportedFile = this.db.prepare(`
        UPDATE TrackFiles
        SET
          library_id = @libraryId,
          album_edition_id = @editionId,
          release_group_id = @groupId,
          canonical_release_mbid = @releaseMbid,
          canonical_release_group_mbid = @groupMbid,
          canonical_track_mbid = @trackMbid,
          canonical_recording_mbid = @recordingMbid,
          track_id = @trackId,
          recording_id = @recordingId,
          file_class = 'audio',
          provider_item_id = NULL,
          source_provider = 'external',
          provider = NULL,
          provider_entity_type = NULL,
          provider_id = NULL,
          source_audio_variant_id = NULL,
          source_quality = COALESCE(source_quality, quality),
          imported_quality = COALESCE(imported_quality, quality),
          verified_at = CURRENT_TIMESTAMP
        WHERE id = @fileId
      `);

      this.db.transaction(() => {
        // Importing monitors the group. An import (auto or manual) is evidence,
        // not an edition choice: it never sets selection_mode = 'manual' and never
        // locks. Only an explicit choice in the UI does. Existing modes are kept.
        this.db.prepare(`
          INSERT INTO LibraryAlbums (
            library_id, release_group_id, selection_mode, locked,
            reason, curation_version, updated_at
          ) VALUES (?, ?, 'auto', 0, 'canonical_manual_import', 1, CURRENT_TIMESTAMP)
          ON CONFLICT(library_id, release_group_id) DO UPDATE SET
            reason = excluded.reason,
            updated_at = CURRENT_TIMESTAMP
        `).run(request.libraryId, release.release_group_id);
        clearUserExclusions(this.db, request.libraryId, release.release_group_id);
        addArtistOfChosenAlbum(this.db, request.libraryId, release.release_group_id);
        // Importing files for an Edition monitors it. Whether it becomes the
        // Album's representative is left to whatever already holds that role:
        // an import is evidence about one Edition, not a verdict on the Album.
        this.db.prepare(`
          INSERT INTO LibraryEditions (
            library_id, edition_id, selection_mode, representative, reason,
            curation_version, selected_at, updated_at
          ) VALUES (
            ?, ?, 'auto',
            NOT EXISTS (
              SELECT 1 FROM LibraryEditions existing
              JOIN AlbumEditions existing_edition ON existing_edition.id = existing.edition_id
              WHERE existing.library_id = ?
                AND existing_edition.release_group_id = ?
                AND existing.representative = 1
            ),
            'canonical_manual_import', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
          )
          ON CONFLICT(library_id, edition_id) DO UPDATE SET
            reason = excluded.reason,
            selected_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        `).run(
          request.libraryId,
          request.editionId,
          request.libraryId,
          release.release_group_id,
        );
        for (const mapping of pending) {
          const track = trackById.get(mapping.trackId)!;
          const exactFileId = fileIds.get(String(mapping.unmappedFileId));
          if (exactFileId == null) {
            // Nothing was imported for this mapping (duplicate/skipped) — the
            // importer's own summary already reports that. Never guess a row.
            continue;
          }
          const reported = loadReportedFile.get(exactFileId) as
            { id: number; library_id: number | null; file_path: string } | undefined;
          if (!reported) {
            throw new Error(
              `Importer reported TrackFiles ${exactFileId} for unmapped file ${mapping.unmappedFileId}, but no such row exists`,
            );
          }
          if (reported.library_id != null && reported.library_id !== request.libraryId) {
            throw new Error(
              `Importer reported TrackFiles ${exactFileId} in library ${reported.library_id}, expected ${request.libraryId}`,
            );
          }
          if (!isUnderLibraryRoot(reported.file_path, library.root_path)) {
            throw new Error(
              `Imported file ${reported.file_path} is outside library root ${library.root_path}`,
            );
          }
          updateImportedFile.run({
            fileId: reported.id,
            libraryId: request.libraryId,
            editionId: request.editionId,
            groupId: release.release_group_id,
            releaseMbid: release.mbid,
            groupMbid: release.group_mbid,
            trackMbid: track.mbid,
            recordingMbid: track.recording_mbid,
            trackId: track.id,
            recordingId: track.recording_id,
          });
        }
      })();

    };

    const verifiedPending: CanonicalManualImportMapping[] = [];
    const reviewReasons: Record<string, string> = {};
    let unverifiedCount = 0;

    const refuse = (mapping: CanonicalManualImportMapping, reason: string) => {
      reviewReasons[String(mapping.unmappedFileId)] = reason;
      return withSqliteWriteGate(() => {
        this.db.prepare("UPDATE UnmappedFiles SET reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(reason, mapping.unmappedFileId);
      }, "manual-import:refused");
    };
    for (const mapping of pending) {
      const track = trackById.get(mapping.trackId)!;
      const unmappedRow = unmappedById.get(mapping.unmappedFileId)!;
      const filePath = unmappedRow.file_path;
      if (unmappedRow.file_size === 0 || (unmappedRow.duration != null && unmappedRow.duration <= 0)) {
        const why = unmappedRow.file_size === 0 ? "empty file (0 bytes)" : "zero or invalid duration";
        console.warn(`[Manual Import] Refusing damaged file ${filePath}: ${why}`);
        await refuse(mapping, DAMAGED_FILE_REASON);
        continue;
      }
      const damage = await this.ensurePlayable(filePath);
      if (damage) {
        console.warn(`[Manual Import] Refusing damaged file ${filePath}: ${damage}`);
        await refuse(mapping, DAMAGED_FILE_REASON);
        continue;
      }
      if (!request.force) {
        const verification = await this.verifyRecording({
          filePath,
          expectedRecordingMbid: track.recording_mbid,
          expectedTitle: track.title,
        });
        if (verification.status === "mismatch") {
          await refuse(mapping, verification.reason ?? `Fingerprint mismatch for ${track.recording_mbid}`);
          continue;
        }
        if (verification.status === "unverified") {
          unverifiedCount += 1;
        }
      }
      verifiedPending.push(mapping);
    }

    const mismatchCount = Object.keys(reviewReasons).length;
    if (verifiedPending.length === 0) {
      return {
        requested: request.mappings.length,
        imported: 0,
        duplicates: 0,
        skipped: alreadyImported + mismatchCount,
        ...(unverifiedCount > 0 ? { unverified: unverifiedCount } : {}),
        ...(mismatchCount > 0 ? { reviewReasons } : {}),
        importedFileIds: {},
      };
    }

    // Manual import replaces what the library already has for these tracks
    // (Lidarr ManualImport: existing files of the imported tracks are deleted
    // and logged). The old files step aside to Unmapped first so the importer
    // does not skip the new ones as duplicates; only once their track got a new
    // file are they deleted. A failed import leaves them in Unmapped, intact.
    const replaced = await withSqliteWriteGate(() => this.stepAsideExistingFiles(request.libraryId, request.editionId, verifiedPending.map((mapping) => trackById.get(mapping.trackId)!)), "manual-import:replace-step-aside");

    const summary = await this.importFiles(
      verifiedPending.map((mapping) => ({
        id: mapping.unmappedFileId,
        providerId: trackById.get(mapping.trackId)!.mbid,
      })),
      {
        libraryRootPath: library.root_path,
        forceCanonicalTags: request.applyStandardTags === true,
        onImportedFiles: files => withSqliteWriteGate(() => bindImportedFiles(files), "manual-import:canonical-bind"),
      },
    );

    // Exact per-mapping operation identity from the importer, keyed by the
    // unmapped file id it was asked to import.
    const importedFileIdByUnmappedId = new Map<number, number>();
    const reported = summary.importedFileIds;
    if (reported instanceof Map) {
      for (const [unmappedId, fileId] of reported) {
        if (Number.isInteger(fileId)) importedFileIdByUnmappedId.set(Number(unmappedId), Number(fileId));
      }
    } else if (reported && typeof reported === "object") {
      for (const [unmappedId, fileId] of Object.entries(reported)) {
        if (Number.isInteger(fileId)) importedFileIdByUnmappedId.set(Number(unmappedId), Number(fileId));
      }
    }

    // `importFiles` is an injectable seam, so verify the contract here too rather
    // than trust it: the reported entries must agree with the summary's own count
    // and refer only to mappings we actually submitted. A summary that claims an
    // import it cannot identify would otherwise fall through the per-mapping
    // "nothing imported for this mapping" branch below and silently leave the
    // file without canonical authority.
    const submittedUnmappedIds = new Set(verifiedPending.map((mapping) => mapping.unmappedFileId));
    for (const unmappedId of importedFileIdByUnmappedId.keys()) {
      if (!submittedUnmappedIds.has(unmappedId)) {
        throw new Error(
          `Legacy importer reported unmapped file ${unmappedId}, which was not part of this import request`,
        );
      }
    }
    if (importedFileIdByUnmappedId.size !== summary.imported) {
      throw new Error(
        `Legacy importer reported ${importedFileIdByUnmappedId.size} imported file id(s) but claims ${summary.imported} imported file(s); refusing to import without exact operation identity`,
      );
    }

    // The importer's reported row is authoritative. Validate it belongs to this
    // operation — it must exist and sit under the target library root — and fail
    // closed otherwise. There is no mbid-based rediscovery fallback: adopting an
    // arbitrary legacy row (including one with a NULL library_id) would silently
    // re-point another library's file.
    await withSqliteWriteGate(() => bindImportedFiles(
      Object.fromEntries([...importedFileIdByUnmappedId].map(([key, id]) => [String(key), id])),
    ), "manual-import:canonical-final");

    const toUnlink = await withSqliteWriteGate(() => this.finishReplacement(replaced), "manual-import:replace-finish");
    for (const filePath of toUnlink) {
      removeLibraryFile(filePath);
      console.log(`[Manual Import] Replaced ${filePath} (deleted)`);
    }
    return {
      ...summary,
      requested: request.mappings.length,
      skipped: summary.skipped + alreadyImported + mismatchCount,
      ...(unverifiedCount > 0 ? { unverified: unverifiedCount } : {}),
      ...(mismatchCount > 0 ? { reviewReasons } : {}),
    };
  }

  /** Move existing audio files of the exact same edition tracks to Unmapped. */
  private stepAsideExistingFiles(libraryId: number, albumEditionId: number, tracks: CanonicalTrackRow[]): Replaced[] {
    const trackIds = [...new Set(tracks.map((track) => track.id))];
    if (trackIds.length === 0) return [];
    const rows = this.db.prepare(`
      SELECT id, file_path AS filePath, recording_id AS recordingId, library_id AS libraryId,
             album_edition_id AS albumEditionId, track_id AS trackId
      FROM TrackFiles
      WHERE library_id = ? AND album_edition_id = ? AND file_type = 'track'
        AND track_id IN (${trackIds.map(() => "?").join(",")})
    `).all(libraryId, albumEditionId, ...trackIds) as Replaced[];
    return rows.filter((row) => moveTrackFileToUnmapped(this.db, row.id, "Replaced by manual import"));
  }

  /**
   * Drop Unmapped rows for stepped-aside files whose exact track now has a
   * newly imported file, returning paths safe to unlink outside the write gate.
   */
  private finishReplacement(replaced: Replaced[]): string[] {
    if (replaced.length === 0) return [];
    const current = this.db.prepare(`
      SELECT file_path AS filePath FROM TrackFiles
      WHERE track_id = ? AND album_edition_id = ? AND library_id = ? AND file_type = 'track'
    `);
    const unmapped = this.db.prepare("SELECT id FROM UnmappedFiles WHERE file_path = ?");
    const dropUnmapped = this.db.prepare("DELETE FROM UnmappedFiles WHERE id = ?");
    const toUnlink: string[] = [];
    for (const old of replaced) {
      const now = current.all(old.trackId, old.albumEditionId, old.libraryId) as Array<{ filePath: string }>;
      if (now.length === 0) continue; // not replaced: stays in Unmapped
      const row = unmapped.get(old.filePath) as { id: number } | undefined;
      const overwritten = now.some((file) =>
        normalizeResolvedPath(file.filePath) === normalizeResolvedPath(old.filePath)
        || sameDirectoryEntry(file.filePath, old.filePath));
      if (row) dropUnmapped.run(row.id);
      if (overwritten) {
        console.log(`[Manual Import] Replaced ${old.filePath} (overwritten in place)`);
      } else {
        toUnlink.push(old.filePath);
      }
    }
    return toUnlink;
  }
}
