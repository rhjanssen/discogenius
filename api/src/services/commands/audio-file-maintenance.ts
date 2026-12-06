import path from "node:path";
import { db } from "../../database.js";
import type { CommandModel } from "./command-model.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import type { DiskAdmissionMeta } from "./disk-admission.js";
import type { SchedulerMaintenanceHandlerContext } from "./scheduler-maintenance-handlers.js";
import { getConfigSection } from "../config/config.js";
import { losslessStorageEnabled } from "../mediafiles/lossless-flac-encoder.js";
import {
  convertLibraryLosslessFile,
  countLosslessSourceFiles,
  countUncheckedFlacFiles,
  listLosslessSourceFileIds,
  listUncheckedFlacFileIds,
} from "../mediafiles/lossless-library-conversion.js";
import {
  backfillAlbumReplayGain,
  countPendingReplayGainAlbums,
  nextPendingReplayGainAlbum,
  replayGainBackfillEnabled,
} from "../mediafiles/replaygain-backfill.js";
import { countPendingLyricsFiles, listPendingLyricsFileIds, lyricsStateKey, reconcileLyricsBatch } from "../mediafiles/lyrics-reconcile.js";
import { buildFlacCompressionReport } from "../mediafiles/flac-compression-report.js";
import { filePassWorkerCount, PassProgress, preparePassScratch, runPool } from "../mediafiles/file-pass-pool.js";
import { notifyMediaServersForPaths } from "../media-servers/media-server-notifier.js";
import { hasPendingImportHandoff } from "./import-admission.js";

const PAGE = 100;

function cancelled(job: CommandModel): boolean {
  return Boolean(CommandQueueManager.get(job.id)?.payload.cancelRequested);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const IMPORT_YIELD_POLL_MS = 1_000;

/**
 * Before a job starts, step aside while a finished download waits for its
 * import. No pause otherwise: the HDD permit already orders the disk work.
 */
async function yieldToPendingImports(job: CommandModel): Promise<void> {
  while (hasPendingImportHandoff() && !cancelled(job)) {
    await new Promise((resolve) => setTimeout(resolve, IMPORT_YIELD_POLL_MS));
  }
}

function libraryRoots(): string[] {
  return (db.prepare("SELECT root_path FROM Libraries WHERE enabled = 1 AND root_path IS NOT NULL")
    .all() as Array<{ root_path: string }>).map((row) => row.root_path);
}

/** Ids in id order, one page at a time, so the pool never holds the whole list. */
async function* pagedIds(list: (afterId: number, limit: number) => number[]): AsyncGenerator<number> {
  let cursor = 0;
  for (;;) {
    const ids = list(cursor, PAGE);
    if (ids.length === 0) return;
    for (const id of ids) yield id;
    cursor = ids[ids.length - 1];
  }
}

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

/**
 * Library pass: every stereo lossless non-FLAC file becomes FLAC, and with
 * "Recompress FLAC to level 8" on, every FLAC not yet checked is trial-encoded
 * and replaced when level 8 saves enough. Up to `file_pass_workers` files are
 * encoded at once; only their copy-in and copy-out take the HDD permit. The
 * rows are the checkpoint: a converted file is no longer a source and a
 * checked FLAC is flagged, so a re-run after a restart only sees what is left.
 * A failed file is skipped for this pass and retried by the next one.
 */
export async function runConvertLossless(job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  const convert = losslessStorageEnabled();
  const recompress = getConfigSection("quality").recompress_flac_level8 === true;
  if (!convert && !recompress) {
    context.updateCommandDescription({ progress: 100, description: "Lossless storage and FLAC recompress are off" });
    return;
  }
  const meta: DiskAdmissionMeta = { role: "other", commandId: job.id, reason: "store lossless as FLAC" };
  const scratchDir = preparePassScratch("lossless");
  const workers = filePassWorkerCount(libraryRoots());
  const progress = new PassProgress(
    (convert ? countLosslessSourceFiles() : 0) + (recompress ? countUncheckedFlacFiles() : 0),
    "files",
  );
  let converted = 0;
  let recompressed = 0;
  let skipped = 0;
  let savedBytes = 0;
  const failures: string[] = [];
  const changedPaths: string[] = [];
  const report = () => context.updateCommandDescription({
    progress: progress.percent(),
    description: `Storing lossless as FLAC level 8 with ${workers} worker(s): ${progress.summary()}`,
  });
  report();

  const work = async (id: number) => {
    await yieldToPendingImports(job);
    if (cancelled(job)) throw new Error("Lossless storage pass cancelled");
    try {
      const outcome = await convertLibraryLosslessFile(id, meta, { isCancelled: () => cancelled(job), scratchDir });
      if (outcome.status === "skipped") {
        skipped += 1;
      } else {
        if (outcome.status === "converted") converted += 1;
        else recompressed += 1;
        savedBytes += outcome.savedBytes;
        changedPaths.push(outcome.filePath);
      }
    } catch (error) {
      if (cancelled(job)) throw error;
      failures.push(`#${id}: ${errorText(error)}`);
      console.warn(`[ConvertLossless] TrackFiles #${id}: ${errorText(error)}`);
    }
    progress.done += 1;
    report();
  };
  if (convert) await runPool(pagedIds(listLosslessSourceFileIds), workers, work);
  if (recompress) await runPool(pagedIds(listUncheckedFlacFileIds), workers, work);

  if (changedPaths.length > 0) void notifyMediaServersForPaths(changedPaths, "convert");
  context.updateCommandDescription({
    progress: 100,
    description: `Converted ${converted} file(s) to FLAC, recompressed ${recompressed} FLAC file(s) at level 8 `
      + `(${gib(savedBytes)} saved), ${skipped} left as is, ${failures.length} failed; ${progress.summary()}`
      + (failures.length > 0 ? ` (first: ${failures[0]})` : ""),
  });
}

/**
 * Library pass: lyric sidecars and embedded lyrics follow the lyrics settings.
 * Each page is stamped with the settings key when done, so a restart or the
 * next scheduled run continues with the files still pending.
 */
export async function runReconcileLyrics(job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  const meta: DiskAdmissionMeta = { role: "other", commandId: job.id, reason: "reconcile lyrics" };
  const state = lyricsStateKey();
  const progress = new PassProgress(countPendingLyricsFiles(state), "files");
  const totals = { written: 0, removed: 0, embedded: 0, failed: 0 };
  const summary = () => `${totals.written} sidecar(s) written, ${totals.removed} removed, `
    + `${totals.embedded} file(s) embedded, ${totals.failed} failed; ${progress.summary()}`;
  let cursor = 0;
  for (;;) {
    await yieldToPendingImports(job);
    if (cancelled(job)) throw new Error("Lyrics reconcile cancelled");
    const ids = listPendingLyricsFileIds(cursor, PAGE, state);
    if (ids.length === 0) break;
    cursor = ids[ids.length - 1];
    const counts = await reconcileLyricsBatch(ids, meta);
    totals.written += counts.written;
    totals.removed += counts.removed;
    totals.embedded += counts.embedded;
    totals.failed += counts.failed;
    progress.done += ids.length;
    context.updateCommandDescription({ progress: progress.percent(), description: `Reconciling lyrics: ${summary()}` });
  }
  context.updateCommandDescription({ progress: 100, description: `Lyrics reconciled: ${summary()}` });
}

/**
 * Library pass: measure ReplayGain for every edition with a stereo track that
 * has no album gain yet. Albums run in the CPU pool; each copies its files to
 * scratch under the HDD permit and measures there.
 */
export async function runBackfillReplayGain(job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  if (!replayGainBackfillEnabled()) {
    context.updateCommandDescription({ progress: 100, description: "ReplayGain tagging is off" });
    return;
  }
  const meta: DiskAdmissionMeta = { role: "other", commandId: job.id, reason: "measure ReplayGain" };
  const scratchDir = preparePassScratch("replaygain");
  const workers = filePassWorkerCount(libraryRoots());
  const progress = new PassProgress(countPendingReplayGainAlbums(), "albums");
  let files = 0;
  const failures: string[] = [];
  const report = () => context.updateCommandDescription({
    progress: progress.percent(),
    description: `Measuring ReplayGain with ${workers} worker(s): ${progress.summary()}, ${files} files`,
  });
  report();

  async function* pendingAlbums(): AsyncGenerator<number> {
    for (let editionId = nextPendingReplayGainAlbum(0); editionId !== null; editionId = nextPendingReplayGainAlbum(editionId)) {
      yield editionId;
    }
  }
  await runPool(pendingAlbums(), workers, async (editionId) => {
    await yieldToPendingImports(job);
    if (cancelled(job)) throw new Error("ReplayGain backfill cancelled");
    try {
      files += await backfillAlbumReplayGain(editionId, meta, () => cancelled(job), { scratchDir });
    } catch (error) {
      if (cancelled(job)) throw error;
      failures.push(`edition ${editionId}: ${errorText(error)}`);
      console.warn(`[BackfillReplayGain] Edition ${editionId}: ${errorText(error)}`);
    }
    progress.done += 1;
    report();
  });
  context.updateCommandDescription({
    progress: 100,
    description: `Measured ReplayGain for ${files} file(s); ${progress.summary()}, ${failures.length} album(s) failed`
      + (failures.length > 0 ? ` (first: ${failures[0]})` : ""),
  });
}

export async function runCheckFlacCompression(job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  context.updateCommandDescription({ progress: 5, description: "Re-encoding a sample of library FLAC files at level 8" });
  const report = await buildFlacCompressionReport({
    meta: { role: "other", commandId: job.id, reason: "check FLAC compression" },
    scratchDir: preparePassScratch("flac-report"),
    workers: filePassWorkerCount(libraryRoots()),
    isCancelled: () => cancelled(job),
  });
  context.updateCommandDescription({ progress: 100, description: report.summary });
}
