import { settleFollowedArtists } from "../mediafiles/unmonitored-file-settlement.js";
import fs from "fs";
import os from "os";
import path from "path";
import { db, withSqliteWriteGate } from "../../database.js";
import { invalidateAllDownloadState } from "../download/download-state.js";
import { Config } from "../config/config.js";
import { listAllowedStagingRoots, LIBRARY_STAGING_DIR_NAME } from "../download/download-routing.js";
import { pruneReservedUnmappedFiles } from "../mediafiles/library-scan-root-review.js";
import { emptyExpiredRecycleBins } from "../mediafiles/recycle-bin.js";
import { releaseUnconfirmedDownloadUnavailability, pruneStaleOfferBugs } from "../download/offer-availability.js";
import { DownloadWaitQueue } from "../download/download-wait-queue.js";
import { LibraryFilesService, removeEmptyParents } from "../mediafiles/library-files.js";
import { resolveLibraryRootPath } from "../mediafiles/library-paths.js";
import { resolvedPathIsInsideRoot } from "../mediafiles/path-utils.js";
import { deriveVideoQuality } from "../mediafiles/audioUtils.js";
import { ArtistStatisticsService } from "../music/artist-statistics-service.js";
import { buildLibraryArtistMonitoredExistsSql } from "../music/managed-artists.js";
import { MusicBrainzArtistCreditService } from "../metadata/musicbrainz-artist-credit-service.js";
import { pruneUnreferencedCatalog } from "../catalog/catalog-pruning-service.js";
import { reconcilePendingVideoMediaCoverFolders } from "../metadata/media-cover-cache-retirement.js";

export interface RuntimeMaintenanceSummary {
  duplicateLibraryFilesRemoved: number;
  duplicateTrackedAssetsRemoved: number;
  staleTrackedAssetsRemoved: number;
  /** Finished commands rows pruned (completed > 1 day) */
  historyJobsPruned: number;
  /** Orphaned /downloads job_* folders removed */
  orphanDownloadFoldersRemoved: number;
  /** Aged discogenius-* scratch dirs removed from the OS temp folder */
  staleTempDirsRemoved: number;
  /** Video files whose quality tag was corrected from stored dimensions */
  videoQualitiesCorrected: number;
  /** TrackFiles rows whose library_root label ('music'/'spatial'/'videos') was repaired to its filesystem path */
  libraryRootsRepaired?: number;
  /** Video MediaCover folders relocated after recording merges */
  videoCoverFoldersRelocated: number;
  /** Files deleted because they belong to unmonitored albums/editions */
  unmonitoredFilesRemoved: number;
  /** Unselected AcquisitionPlans pruned */
  catalogPlansPruned: number;
  /** Unreferenced non-library Albums pruned */
  catalogAlbumsPruned: number;
  /** Unreferenced filtering-excluded AlbumEditions pruned */
  catalogEditionsPruned: number;
  /** Orphaned audio Recordings pruned */
  catalogRecordingsPruned: number;
  /** Orphaned unmonitored ArtistMetadata pruned */
  catalogArtistsPruned: number;
  /** True when the run stopped early due to reaching the hard time limit */
  timedOut?: boolean;
}

export interface RuntimeMaintenanceOptions {
  /** Maximum duration in ms before stopping cleanly. Default: 15 minutes (900_000 ms). */
  timeoutMs?: number;
  /** Explicit deadline timestamp (Date.now() + timeoutMs). */
  deadline?: number;
  /** Callback to check if cancellation was requested. */
  isCancelled?: () => boolean;
  /** Progress callback (progress 0-100, description string). */
  onProgress?: (progress: number, description: string) => void;
  /** Cooperative yield to event loop. Default: setImmediate. */
  yieldToEventLoop?: () => Promise<void>;
}

const ORPHAN_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function isSameOrInside(candidate: string, root: string): boolean {
  const a = path.resolve(candidate);
  const b = path.resolve(root);
  return a === b || a.startsWith(`${b}${path.sep}`);
}

function overlapsActivePath(candidate: string, activePath: string): boolean {
  return isSameOrInside(candidate, activePath) || isSameOrInside(activePath, candidate);
}

function newestMtimeMsInTree(targetPath: string): number {
  let newest = 0;
  try {
    const stat = fs.statSync(targetPath);
    newest = stat.mtimeMs;
    if (!stat.isDirectory()) return newest;
  } catch {
    return 0;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    const childMtime = newestMtimeMsInTree(path.join(targetPath, entry.name));
    if (childMtime > newest) newest = childMtime;
  }
  return newest;
}

/**
 * Remove orphaned staging folders under both `<library>/.discogenius-staging`
 * and the fallback downloads root that are not referenced by an active
 * queued/started command.
 *
 * - `job_<id>` folders belonging to completed/cancelled commands are removed immediately.
 * - Unreferenced / unknown orphans (e.g. from a hard crash) older than
 *   24 hours are deleted without asking.
 */
export function pruneOrphanDownloadFolders(): number {
  const stagingRoots = listAllowedStagingRoots();
  const nowMs = Date.now();

  const activeRows = db.prepare(`
    SELECT id, payload FROM commands
    WHERE status IN ('queued', 'started')
  `).all() as Array<{ id: number; payload: string | null }>;

  const activeJobIds = new Set<number>();
  const activePaths = new Set<string>();
  for (const row of activeRows) {
    activeJobIds.add(Number(row.id));
    if (!row.payload) continue;
    try {
      const parsed = JSON.parse(row.payload) as {
        originalJobId?: unknown;
        path?: unknown;
        downloadImportHandoff?: { importPayload?: { path?: unknown } };
      };
      const originalJobId = Number(parsed.originalJobId);
      if (Number.isFinite(originalJobId) && originalJobId > 0) {
        activeJobIds.add(originalJobId);
      }
      if (typeof parsed.path === "string" && parsed.path.trim()) {
        activePaths.add(path.resolve(parsed.path));
      }
      const handoffPath = parsed.downloadImportHandoff?.importPayload?.path;
      if (typeof handoffPath === "string" && handoffPath.trim()) {
        activePaths.add(path.resolve(handoffPath));
      }
    } catch {
      // Ignore malformed JSON payloads.
    }
  }

  const commandStatusStmt = db.prepare("SELECT status FROM commands WHERE id = ?");
  const isInsideActiveStaging = (candidate: string): boolean => {
    for (const activePath of activePaths) {
      if (isSameOrInside(candidate, activePath)) return true;
    }
    return false;
  };
  const isPathProtectedFromDeletion = (candidate: string): boolean => {
    for (const activePath of activePaths) {
      if (overlapsActivePath(candidate, activePath)) return true;
    }
    return false;
  };

  let removed = 0;
  for (const stagingRoot of stagingRoots) {
    if (!fs.existsSync(stagingRoot)) continue;
    const isLibraryStagingRoot = path.basename(stagingRoot) === LIBRARY_STAGING_DIR_NAME;

    const visit = (directory: string, depth: number): boolean => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        return false;
      }
      let containsProtected = false;
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (isInsideActiveStaging(fullPath)) {
          containsProtected = true;
          continue;
        }

        if (entry.isDirectory()) {
          const jobMatch = /^job_(\d+)$/u.exec(entry.name);
          if (jobMatch) {
            const jobId = Number(jobMatch[1]);
            if (!Number.isFinite(jobId) || activeJobIds.has(jobId) || isPathProtectedFromDeletion(fullPath)) {
              containsProtected = true;
              continue;
            }
            const statusRow = commandStatusStmt.get(jobId) as { status?: string } | undefined;
            const isFinishedCommand = statusRow?.status === "completed" || statusRow?.status === "cancelled";
            const ageMs = nowMs - newestMtimeMsInTree(fullPath);
            if (!isFinishedCommand && ageMs < ORPHAN_STAGING_MAX_AGE_MS) {
              continue;
            }
            try {
              fs.rmSync(fullPath, { recursive: true, force: true });
              removed += 1;
              removeEmptyParents(path.dirname(fullPath), stagingRoot);
            } catch {
              // Ignore locked/in-use folders; next housekeeping pass retries.
            }
            continue;
          }
          const childProtected = visit(fullPath, depth + 1);
          if (childProtected) {
            containsProtected = true;
            continue;
          }
          // Prune aged stray leaf directories inside library staging roots
          // (e.g. crashed downloads that never created a job_<id> subfolder).
          if (isLibraryStagingRoot && fs.existsSync(fullPath) && !isPathProtectedFromDeletion(fullPath)) {
            try {
              const remaining = fs.readdirSync(fullPath);
              if (remaining.length === 0) {
                fs.rmdirSync(fullPath);
              } else if (depth >= 2 && nowMs - newestMtimeMsInTree(fullPath) >= ORPHAN_STAGING_MAX_AGE_MS) {
                fs.rmSync(fullPath, { recursive: true, force: true });
                removed += 1;
                removeEmptyParents(path.dirname(fullPath), stagingRoot);
              }
            } catch {
              // Best-effort cleanup.
            }
          }
        } else if (isLibraryStagingRoot && !isPathProtectedFromDeletion(fullPath)) {
          try {
            const stat = fs.statSync(fullPath);
            if (nowMs - stat.mtimeMs >= ORPHAN_STAGING_MAX_AGE_MS) {
              fs.rmSync(fullPath, { force: true });
              removed += 1;
            }
          } catch {
            // Best-effort cleanup.
          }
        }
      }
      return containsProtected;
    };
    visit(stagingRoot, 0);
  }
  const prunedStagingRows = pruneReservedUnmappedFiles();
  if (prunedStagingRows > 0) {
    console.log(`[Maintenance] Pruned ${prunedStagingRows} reserved/staging row(s) from UnmappedFiles`);
  }
  return removed;
}

/**
 * Remove aged Discogenius scratch directories under the OS temp folder. Retag
 * cover renders and other transient work create `discogenius-*` temp dirs and
 * normally clean up after themselves, but a crash mid-run can leak them —
 * Lidarr-style temp housekeeping keeps the temp tree from growing forever.
 */
export function pruneStaleTempDirectories(maxAgeMs = 6 * 60 * 60 * 1000): number {
  const tempRoot = os.tmpdir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tempRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  const now = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("discogenius-")) continue;
    const fullPath = path.join(tempRoot, entry.name);
    try {
      const stats = fs.statSync(fullPath);
      if (now - stats.mtimeMs < maxAgeMs) continue;
      fs.rmSync(fullPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Ignore locked/in-use temp dirs; the next pass retries.
    }
  }
  return removed;
}

type MaintenanceLoopOptions = {
  isCancelled?: () => boolean;
  isTimedOut?: () => boolean;
  yieldToEventLoop?: () => Promise<void>;
};

async function runBoundedMaintenanceWrites<T>(
  items: readonly T[],
  apply: (item: T) => number,
  label: string,
  options?: MaintenanceLoopOptions,
  chunkSize = 50,
): Promise<{ changed: number; timedOut: boolean }> {
  const yieldFn = options?.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  let changed = 0;
  for (let i = 0; i < items.length; i += chunkSize) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.isTimedOut?.()) return { changed, timedOut: true };
    const chunk = items.slice(i, i + chunkSize);
    changed += await withSqliteWriteGate(() => db.transaction(() => {
      let chunkChanges = 0;
      for (const item of chunk) chunkChanges += apply(item);
      return chunkChanges;
    })(), label);
    await yieldFn();
  }
  return { changed, timedOut: false };
}

/** Re-tag on-disk videos whose quality drifted from stored width/height. */
export async function correctVideoQualitiesFromDimensions(options?: MaintenanceLoopOptions): Promise<number> {
  const rows = db.prepare(`
    SELECT id, quality, width, height
    FROM TrackFiles
    WHERE file_type = 'video'
      AND width IS NOT NULL
      AND height IS NOT NULL
      AND width > 0
      AND height > 0
  `).all() as Array<{ id: number; quality: string | null; width: number; height: number }>;

  const update = db.prepare("UPDATE TrackFiles SET quality = @derived WHERE id = @id AND quality IS @quality");
  const corrections = rows.flatMap((row) => {
    const derived = deriveVideoQuality({ width: row.width, height: row.height });
    const current = String(row.quality || "").trim().toUpperCase();
    return derived && derived !== current ? [{ id: row.id, quality: row.quality, derived }] : [];
  });
  return (await runBoundedMaintenanceWrites(corrections, (correction) => update.run(correction).changes, "housekeeping:video-quality", options)).changed;
}

function resolveContainingRootForRepair(
  row: { file_path: string; library_root: string; linked_root_path: string | null },
  fallbackRoots: readonly string[],
): string | null {
  if (!row.file_path || !path.isAbsolute(row.file_path)) return null;

  const linkedRoot = String(row.linked_root_path || "").trim();
  if (linkedRoot && path.isAbsolute(linkedRoot) && resolvedPathIsInsideRoot(row.file_path, linkedRoot)) {
    return linkedRoot;
  }

  const labelRoot = resolveLibraryRootPath(row.library_root, row.file_path);
  if (labelRoot && path.isAbsolute(labelRoot) && resolvedPathIsInsideRoot(row.file_path, labelRoot)) {
    return labelRoot;
  }

  for (const candidate of fallbackRoots) {
    if (resolvedPathIsInsideRoot(row.file_path, candidate)) {
      return candidate;
    }
  }
  return null;
}

function relativePathInsideRoot(filePath: string, rootPath: string): string | null {
  const rawRelative = path.relative(rootPath, filePath);
  if (
    rawRelative
    && rawRelative !== ".."
    && !rawRelative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(rawRelative)
  ) {
    return rawRelative;
  }
  const resolvedRootSegments = path.resolve(rootPath).replace(/[\\/]+$/, "").split(path.sep);
  const resolvedFileSegments = path.resolve(filePath).split(path.sep);
  if (resolvedFileSegments.length <= resolvedRootSegments.length) return null;
  return resolvedFileSegments.slice(resolvedRootSegments.length).join(path.sep) || null;
}

/**
 * Repair TrackFiles rows whose library_root stored a root key label
 * ('music', 'spatial', 'videos') instead of the configured filesystem path.
 */
export async function repairTrackFileLibraryRootLabels(options?: MaintenanceLoopOptions): Promise<number> {
  const rows = db.prepare(`
    SELECT tf.id, tf.library_id, tf.file_path, tf.library_root, l.root_path AS linked_root_path
    FROM TrackFiles tf
    LEFT JOIN Libraries l ON l.id = tf.library_id
    WHERE tf.library_root IN ('music', 'spatial', 'videos')
  `).all() as Array<{ id: number; library_id: number | null; file_path: string; library_root: string; linked_root_path: string | null }>;
  if (rows.length === 0) return 0;

  const fallbackRoots = Array.from(new Set(
    [
      ...(db.prepare("SELECT root_path FROM Libraries WHERE root_path IS NOT NULL").all() as Array<{ root_path: string }>)
        .map((r) => String(r.root_path || "").trim()),
      Config.getMusicPath(),
      Config.getSpatialPath(),
      Config.getVideoPath(),
    ].filter((candidate): candidate is string => Boolean(candidate) && path.isAbsolute(candidate)),
  )).sort((a, b) => b.length - a.length);

  const update = db.prepare(`
    UPDATE TrackFiles
    SET library_root = @root, relative_path = @relativePath
    WHERE id = @id AND file_path = @file_path AND library_root = @library_root AND library_id IS @library_id
  `);
  const repairs = rows.flatMap((row) => {
    const root = resolveContainingRootForRepair(row, fallbackRoots);
    const relativePath = root && relativePathInsideRoot(row.file_path, root);
    return relativePath ? [{ ...row, root, relativePath }] : [];
  });
  return (await runBoundedMaintenanceWrites(repairs, (repair) => update.run(repair).changes, "housekeeping:library-roots", options)).changed;
}

export async function runRuntimeMaintenance(options?: RuntimeMaintenanceOptions): Promise<RuntimeMaintenanceSummary> {
  const summary: RuntimeMaintenanceSummary = {
    duplicateLibraryFilesRemoved: 0,
    duplicateTrackedAssetsRemoved: 0,
    staleTrackedAssetsRemoved: 0,
    historyJobsPruned: 0,
    orphanDownloadFoldersRemoved: 0,
    staleTempDirsRemoved: 0,
    videoQualitiesCorrected: 0,
    libraryRootsRepaired: 0,
    videoCoverFoldersRelocated: 0,
    unmonitoredFilesRemoved: 0,
    catalogPlansPruned: 0,
    catalogAlbumsPruned: 0,
    catalogEditionsPruned: 0,
    catalogRecordingsPruned: 0,
    catalogArtistsPruned: 0,
    timedOut: false,
  };

  const timeoutMs = options?.timeoutMs ?? (
    process.env.DISCOGENIUS_HOUSEKEEPING_TIMEOUT_MS
      ? Number(process.env.DISCOGENIUS_HOUSEKEEPING_TIMEOUT_MS)
      : 15 * 60 * 1000
  );
  const deadline = options?.deadline ?? (Date.now() + timeoutMs);
  const isTimedOut = () => Date.now() >= deadline;
  const yieldFn = options?.yieldToEventLoop ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
  const checkCancelled = () => {
    if (options?.isCancelled?.()) {
      throw new Error("Housekeeping cancellation requested");
    }
  };
  const reportProgress = (progress: number, description: string) => {
    options?.onProgress?.(progress, description);
  };
  const loopOptions = {
    isCancelled: options?.isCancelled,
    isTimedOut,
    yieldToEventLoop: yieldFn,
  };

  // Step 1: Stale tracked assets
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(10, "Checking stale tracked assets");
  summary.staleTrackedAssetsRemoved = (await LibraryFilesService.pruneStaleTrackedAssets(undefined, loopOptions)).removed;

  // Step 2: Duplicate tracked assets
  // Scope deduplication only to artists with duplicate groups to avoid
  // acquiring the SQLite write gate thousands of times when no duplicates exist.
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(20, "Pruning duplicate tracked assets");
  const sidecarArtistsWithDuplicates = db.prepare(`
    SELECT DISTINCT artist_id FROM (
      SELECT artist_id FROM MetadataFiles
      GROUP BY artist_id, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type, provider_id, file_type, library_root, library_slot
      HAVING COUNT(*) > 1
      UNION
      SELECT artist_id FROM ExtraFiles
      GROUP BY artist_id, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type, provider_id, file_type, library_root, library_slot
      HAVING COUNT(*) > 1
      UNION
      SELECT artist_id FROM LyricFiles
      GROUP BY artist_id, canonical_release_group_mbid, canonical_release_mbid, canonical_track_mbid, canonical_recording_mbid, provider, provider_entity_type, provider_id, library_root, library_slot
      HAVING COUNT(*) > 1
    )
  `).all() as Array<{ artist_id: string }>;

  for (let i = 0; i < sidecarArtistsWithDuplicates.length; i++) {
    if (isTimedOut()) { summary.timedOut = true; return summary; }
    checkCancelled();
    await yieldFn();
    const artist = sidecarArtistsWithDuplicates[i];
    reportProgress(
      20 + Math.floor(((i + 1) / sidecarArtistsWithDuplicates.length) * 15),
      `Pruning duplicate sidecars (${i + 1}/${sidecarArtistsWithDuplicates.length})`,
    );
    summary.duplicateTrackedAssetsRemoved += await withSqliteWriteGate(
      () => LibraryFilesService.pruneDuplicateTrackedAssets(artist.artist_id).removed,
      "housekeeping:duplicate-assets:artist",
    );
  }

  // Step 3: Orphan download folders
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(40, "Pruning orphan download folders");
  summary.orphanDownloadFoldersRemoved = pruneOrphanDownloadFolders();

  // Step 3b: Relocate pending video MediaCover folders left by recording merges
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(45, "Reconciling relocated video cover folders");
  summary.videoCoverFoldersRelocated = await reconcilePendingVideoMediaCoverFolders(loopOptions);

  // Step 4: Stale temp directories
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(50, "Pruning stale temp directories");
  summary.staleTempDirsRemoved = pruneStaleTempDirectories();
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(52, "Emptying expired recycle bins");
  await emptyExpiredRecycleBins(Date.now(), loopOptions);

  // Step 5: Correct video qualities
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(55, "Correcting video qualities");
  summary.videoQualitiesCorrected = await correctVideoQualitiesFromDimensions(loopOptions);
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(57, "Repairing library root labels");
  summary.libraryRootsRepaired = await repairTrackFileLibraryRootLabels(loopOptions);

  // Step 6: Prune unmonitored files
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(60, "Pruning unmonitored files");
  summary.unmonitoredFilesRemoved = (await settleFollowedArtists({
    ...loopOptions,
    onProgress: (completed, total) => {
      reportProgress(
        60 + Math.floor((completed / total) * 7),
        `Pruning unmonitored files (${completed}/${total})`,
      );
    },
  })).deleted;

  // Distinct physical paths remain distinct TrackFiles. Deleting only their
  // rows makes the next scan mint new IDs for the same files and breaks linked
  // extras and durable file plans. Acquisition/import owns quality replacement.

  // Step 6b: Bounded pruning of unreferenced non-library catalog rows so
  // CompactDatabase can reclaim space on bloated SQLite databases.
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(68, "Pruning unreferenced catalog rows");
  // Bound catalog pruning to at most half the remaining budget (max 5 min) so
  // stats refresh and command history pruning always finish in the same pass.
  const catalogPruneDeadline = Math.min(deadline, Date.now() + Math.min(5 * 60 * 1000, Math.max(10_000, Math.floor((deadline - Date.now()) / 2))));
  const catalogPruned = await pruneUnreferencedCatalog({
    isCancelled: options?.isCancelled,
    isTimedOut: () => isTimedOut() || Date.now() >= catalogPruneDeadline,
    yieldToEventLoop: yieldFn,
  });
  summary.catalogPlansPruned = catalogPruned.acquisitionPlansPruned;
  summary.catalogAlbumsPruned = catalogPruned.albumsPruned;
  summary.catalogEditionsPruned = catalogPruned.editionsPruned;
  summary.catalogRecordingsPruned = catalogPruned.recordingsPruned;
  summary.catalogArtistsPruned = catalogPruned.artistsPruned;

  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  reportProgress(72, "Naming artist credits");
  const namedArtists = await MusicBrainzArtistCreditService.nameStoredArtistCredits({
    isStopped: () => isTimedOut() || Boolean(options?.isCancelled?.()),
    yieldToEventLoop: yieldFn,
  });
  if (namedArtists > 0) console.log(`[Maintenance] Named the credits of ${namedArtists} artist(s) that held a MusicBrainz ID.`);

  // Step 7: Unconfirmed unavailable offers
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(75, "Clearing unconfirmed unavailable offers");
  const released = await releaseUnconfirmedDownloadUnavailability(db, yieldFn, {
    isCancelled: options?.isCancelled,
    isTimedOut,
  });
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  if (released.items || released.streaks) {
    console.warn(
      `[HOUSEKEEPING] Cleared ${released.items} unconfirmed unavailable offer(s) `
      + `and ${released.streaks} failure streak(s)`,
    );
  }
  const prunedBugs = await pruneStaleOfferBugs(db, yieldFn, {
    isCancelled: options?.isCancelled,
    isTimedOut,
  });
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  if (prunedBugs > 0) {
    console.log(`[HOUSEKEEPING] Pruned ${prunedBugs} stale offer bug warning(s)`);
  }

  invalidateAllDownloadState();

  // Step 8: Refresh artist statistics
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(80, "Refreshing artist statistics");
  const monitoredArtistIds = (db.prepare(`
    SELECT CAST(a.id AS TEXT) AS id
    FROM ArtistMetadata a
    WHERE ${buildLibraryArtistMonitoredExistsSql("a")}
  `).all() as Array<{ id: string }>).map((row) => row.id);
  if (monitoredArtistIds.length > 0) {
    await ArtistStatisticsService.refreshAsync(monitoredArtistIds, {
      ...loopOptions,
      onProgress: (completed, total) => {
        reportProgress(
          80 + Math.floor((completed / total) * 9),
          `Refreshing artist statistics (${completed}/${total})`,
        );
      },
    });
  }

  // Step 9: History and orphan claims
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  reportProgress(90, "Pruning command history");
  // Prune finished commands rows older than 1 day
  const pruneResult = await withSqliteWriteGate(() => db.prepare(`
    DELETE FROM commands
    WHERE status IN ('completed', 'failed', 'cancelled')
      AND COALESCE(completed_at, updated_at) < datetime('now', '-1 day')
  `).run(), "housekeeping:history");
  summary.historyJobsPruned = pruneResult.changes;
  if (isTimedOut()) { summary.timedOut = true; return summary; }
  checkCancelled();
  await yieldFn();
  try {
    await withSqliteWriteGate(() => DownloadWaitQueue.recoverOrphanClaims(), "housekeeping:orphan-claims");
  } catch (orphanErr) {
    console.warn("[Maintenance] Failed to recover orphan wait queue claims:", orphanErr);
  }

  reportProgress(100, "Housekeeping completed");

  if (
    summary.duplicateTrackedAssetsRemoved > 0 ||
    summary.staleTrackedAssetsRemoved > 0 ||
    summary.duplicateLibraryFilesRemoved > 0 ||
    summary.orphanDownloadFoldersRemoved > 0 ||
    summary.staleTempDirsRemoved > 0 ||
    summary.videoQualitiesCorrected > 0 ||
    summary.videoCoverFoldersRelocated > 0 ||
    summary.unmonitoredFilesRemoved > 0 ||
    summary.catalogPlansPruned > 0 ||
    summary.catalogAlbumsPruned > 0 ||
    summary.catalogEditionsPruned > 0 ||
    summary.catalogRecordingsPruned > 0 ||
    summary.catalogArtistsPruned > 0
  ) {
    console.log(
      `[Maintenance] Removed ${summary.duplicateLibraryFilesRemoved} duplicate media file row(s), ` +
      `${summary.duplicateTrackedAssetsRemoved} duplicate tracked asset(s), ` +
      `${summary.staleTrackedAssetsRemoved} stale tracked asset row(s), ` +
      `${summary.orphanDownloadFoldersRemoved} orphan download folder(s), ` +
      `${summary.staleTempDirsRemoved} temp dir(s), ` +
      `${summary.unmonitoredFilesRemoved} unmonitored file(s), ` +
      `relocated ${summary.videoCoverFoldersRelocated} video cover folder(s), ` +
      `pruned catalog (${summary.catalogPlansPruned} plan(s), ${summary.catalogAlbumsPruned} album(s), ` +
      `${summary.catalogEditionsPruned} edition(s), ${summary.catalogRecordingsPruned} recording(s), ` +
      `${summary.catalogArtistsPruned} artist(s)), ` +
      `corrected ${summary.videoQualitiesCorrected} video quality tag(s).`,
    );
  } else {
    console.log("[Maintenance] Nothing to clean up.");
  }

  return summary;
}

