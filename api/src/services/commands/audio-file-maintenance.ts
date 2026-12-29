import type { CommandModel } from "./command-model.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import type { DiskAdmissionMeta } from "./disk-admission.js";
import type { SchedulerMaintenanceHandlerContext } from "./scheduler-maintenance-handlers.js";
import { getConfigSection } from "../config/config.js";
import { losslessStorageEnabled } from "../mediafiles/lossless-flac-encoder.js";
import { AudioTagService, syncTrackArtistCredits } from "../mediafiles/audio-tag-service.js";
import {
  convertLibraryLosslessFile,
  type AlbumRetag,
  countLosslessSourceFiles,
  countUncheckedFlacFiles,
  pendingLosslessSourceAlbums,
  pendingUncheckedFlacAlbums,
} from "../mediafiles/lossless-library-conversion.js";
import {
  backfillAlbumReplayGain,
  countPendingReplayGainAlbums,
  nextPendingReplayGainAlbum,
  replayGainBackfillEnabled,
} from "../mediafiles/replaygain-backfill.js";
import { listPendingLyricsFilePage, lyricsStateKey, reconcileLyricsBatch, type PendingLyricsCursor } from "../mediafiles/lyrics-reconcile.js";
import { buildFlacCompressionReport } from "../mediafiles/flac-compression-report.js";
import { freeSpaceShortage } from "../mediafiles/free-space.js";
import {
  maxFilePassWorkers,
  PassProgress,
  runAdaptivePool,
  type AdaptivePoolOptions,
} from "../mediafiles/file-pass-pool.js";
import { hasPendingImportHandoff, importExecutionIsActive } from "./import-admission.js";

const PAGE = 100;

function cancelled(job: CommandModel): boolean {
  return CommandQueueManager.stopRequested(job.id);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const IMPORT_YIELD_POLL_MS = 1_000;
export const IMPORT_YIELD_MAX_WAIT_MS = 30_000;

/**
 * Before a job starts, step aside while a download is actively importing or
 * waits for its import. Actively heartbeating imports keep maintenance paused
 * so it does not wake mid-import on a busy HDD; unstarted pending handoffs are
 * still bounded so a stranded handoff cannot starve maintenance forever.
 */
export async function yieldToPendingImports(
  job: CommandModel,
  options: { pollMs?: number; maxWaitMs?: number } = {},
): Promise<boolean> {
  const pollMs = Math.max(1, options.pollMs ?? IMPORT_YIELD_POLL_MS);
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? IMPORT_YIELD_MAX_WAIT_MS);
  let pendingDeadline: number | null = null;
  while (!cancelled(job)) {
    if (importExecutionIsActive({ liveLeaseOnly: true })) {
      pendingDeadline = null;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    if (!hasPendingImportHandoff()) return true;
    const now = Date.now();
    pendingDeadline ??= now + maxWaitMs;
    const remaining = pendingDeadline - now;
    if (remaining <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
  return true;
}

function importContending(): boolean {
  return importExecutionIsActive({ liveLeaseOnly: true }) || hasPendingImportHandoff();
}

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export function formatSavedBytes(bytes: number): string {
  const value = Number.isFinite(bytes) ? bytes : 0;
  if (value === 0) return "0 B";
  const sign = value < 0 ? "-" : "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let scaled = Math.abs(value);
  let unit = 0;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit += 1;
  }
  return `${sign}${unit === 0 ? Math.round(scaled) : scaled.toFixed(1)} ${units[unit]}`;
}

/**
 * Library pass: every stereo lossless non-FLAC file becomes FLAC, and with
 * "Recompress FLAC to level 8" on, every FLAC not yet checked is trial-encoded
 * and replaced when level 8 saves enough. Each of the `file_pass_workers`
 * workers takes a whole album and encodes its files one by one, so two workers
 * never wait on the same album folder lock; only each file's copy-in and
 * copy-out take the folder lock and the HDD permit. The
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
  const maxWorkers = maxFilePassWorkers();
  let activeWorkers = 1;
  const progress = new PassProgress(
    (convert ? countLosslessSourceFiles() : 0) + (recompress ? countUncheckedFlacFiles() : 0),
    "files",
  );
  let converted = 0;
  let recompressed = 0;
  let skipped = 0;
  let damaged = 0;
  let savedBytes = 0;
  let shortage: string | null = null;
  const failures: string[] = [];
  const report = () => context.updateCommandDescription({
    progress: progress.percent(),
    description: `Storing lossless as FLAC level 8 with ${activeWorkers}/${maxWorkers} worker(s): ${progress.summary()}, saved ${formatSavedBytes(savedBytes)}`,
  });
  report();

  const poolOptions: AdaptivePoolOptions = {
    maxConcurrency: maxWorkers,
    isImportActive: importContending,
    onConcurrencyChange: (next) => {
      activeWorkers = next;
      report();
    },
  };

  const convertFile = async (id: number, albumRetag: AlbumRetag) => {
    await yieldToPendingImports(job);
    if (cancelled(job)) throw new Error("Lossless storage pass cancelled");
    // A snapshot keeps the old file, so a conversion can cost as much room as a download.
    shortage ??= await freeSpaceShortage();
    if (shortage) return;
    try {
      const outcome = await convertLibraryLosslessFile(id, meta, { isCancelled: () => cancelled(job), albumRetag });
      if (outcome.status === "skipped") {
        skipped += 1;
      } else if (outcome.status === "damaged") {
        damaged += 1;
        failures.push(`#${id}: ${outcome.error}`);
        console.warn(`[ConvertLossless] TrackFiles #${id} marked damaged (will not retry): ${outcome.error}`);
      } else {
        if (outcome.status === "converted") converted += 1;
        else recompressed += 1;
        savedBytes += outcome.savedBytes;
      }
    } catch (error) {
      if (cancelled(job)) throw error;
      failures.push(`#${id}: ${errorText(error)}`);
      console.warn(`[ConvertLossless] TrackFiles #${id}: ${errorText(error)}`);
    }
    progress.done += 1;
    report();
  };
  // One session per album: the cover is encoded once and the credits are synced
  // once, on the first file that actually converts, so a skipped album pays nothing.
  const convertAlbum = async (fileIds: number[]) => {
    const session = AudioTagService.createRetagSession();
    let prepared: Promise<void> | null = null;
    const prepare = async () => {
      prepared ??= (async () => {
        await syncTrackArtistCredits(fileIds);
        await session.warmAlbumCovers(fileIds);
      })();
      try {
        await prepared;
      } catch (error) {
        prepared = null;
        throw error;
      }
    };
    try {
      for (const id of fileIds) await convertFile(id, { session, prepare });
    } finally {
      session.close();
    }
  };
  if (convert) await runAdaptivePool(pendingLosslessSourceAlbums(), poolOptions, convertAlbum);
  if (recompress) await runAdaptivePool(pendingUncheckedFlacAlbums(), poolOptions, convertAlbum);

  context.updateCommandDescription({
    progress: 100,
    description: (shortage ? `Stopped, the next run goes on: ${shortage} ` : "")
      + `Converted ${converted} file(s) to FLAC, recompressed ${recompressed} FLAC file(s) at level 8 `
      + `(${gib(savedBytes)} saved), ${skipped} left as is, ${failures.length} failed`
      + (damaged > 0 ? ` (${damaged} damaged)` : "")
      + `; ${progress.summary()}`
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
  const startedAt = Date.now();
  const totals = { files: 0, written: 0, removed: 0, embedded: 0, failed: 0 };
  const summary = () => {
    const hours = (Date.now() - startedAt) / 3_600_000;
    const rate = totals.files > 0 && hours > 0 ? `, ${Math.round(totals.files / hours)} files/hour` : "";
    return `${totals.written} sidecar(s) written, ${totals.removed} removed, `
      + `${totals.embedded} file(s) embedded, ${totals.failed} failed; ${totals.files} file(s)${rate}`;
  };
  let cursor: PendingLyricsCursor | null = null;
  for (;;) {
    await yieldToPendingImports(job);
    if (cancelled(job)) throw new Error("Lyrics reconcile cancelled");
    const page = listPendingLyricsFilePage(cursor, PAGE, state);
    if (page.ids.length === 0) break;
    cursor = page.nextCursor;
    const counts = await reconcileLyricsBatch(page.ids, meta, {
      isCancelled: () => cancelled(job),
      onBeforeFile: () => yieldToPendingImports(job),
    });
    if (cancelled(job)) throw new Error("Lyrics reconcile cancelled");
    totals.files += page.ids.length;
    totals.written += counts.written;
    totals.removed += counts.removed;
    totals.embedded += counts.embedded;
    totals.failed += counts.failed;
    context.updateCommandDescription({ progress: 1, description: `Reconciling lyrics: ${summary()}` });
    if (!cursor) break;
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
  const maxWorkers = maxFilePassWorkers();
  let activeWorkers = 1;
  const progress = new PassProgress(countPendingReplayGainAlbums(), "albums");
  let files = 0;
  const failures: string[] = [];
  const report = () => context.updateCommandDescription({
    progress: progress.percent(),
    description: `Measuring ReplayGain with ${activeWorkers}/${maxWorkers} worker(s): ${progress.summary()}, ${files} files`,
  });
  report();

  async function* pendingAlbums(): AsyncGenerator<number> {
    for (let editionId = nextPendingReplayGainAlbum(0); editionId !== null; editionId = nextPendingReplayGainAlbum(editionId)) {
      yield editionId;
    }
  }
  await runAdaptivePool(
    pendingAlbums(),
    {
      maxConcurrency: maxWorkers,
      isImportActive: importContending,
      onConcurrencyChange: (next) => {
        activeWorkers = next;
        report();
      },
    },
    async (editionId) => {
      await yieldToPendingImports(job);
      if (cancelled(job)) throw new Error("ReplayGain backfill cancelled");
      try {
        files += await backfillAlbumReplayGain(editionId, meta, () => cancelled(job));
      } catch (error) {
        if (cancelled(job)) throw error;
        failures.push(`edition ${editionId}: ${errorText(error)}`);
        console.warn(`[BackfillReplayGain] Edition ${editionId}: ${errorText(error)}`);
      }
      progress.done += 1;
      report();
    },
  );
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
    workers: maxFilePassWorkers(),
    isCancelled: () => cancelled(job),
  });
  context.updateCommandDescription({ progress: 100, description: report.summary });
}
