import type { CommandModel } from "./command-model.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import type { DiskAdmissionMeta } from "./disk-admission.js";
import type { SchedulerMaintenanceHandlerContext } from "./scheduler-maintenance-handlers.js";
import { alacConversionEnabled } from "../mediafiles/alac-flac-encoder.js";
import {
  convertLibraryAlacFile,
  countAlacTrackFiles,
  listAlacTrackFileIds,
} from "../mediafiles/alac-flac-library-conversion.js";
import {
  backfillAlbumReplayGain,
  countPendingReplayGainAlbums,
  nextPendingReplayGainAlbum,
  replayGainBackfillEnabled,
} from "../mediafiles/replaygain-backfill.js";
import { buildFlacCompressionReport } from "../mediafiles/flac-compression-report.js";
import { notifyMediaServersForPaths } from "../media-servers/media-server-notifier.js";

const PAGE = 100;
/** Pause between albums so a waiting download or import gets the disk first. */
const REPLAYGAIN_ALBUM_PAUSE_MS = 2_000;

function cancelled(job: CommandModel): boolean {
  return Boolean(CommandQueueManager.get(job.id)?.payload.cancelRequested);
}

function progress(done: number, total: number): number {
  return total > 0 ? Math.min(99, Math.max(1, Math.round((done / total) * 100))) : 1;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Library pass: every stereo ALAC TrackFiles row becomes FLAC. The rows are
 * the checkpoint: a converted file is no longer ALAC, so a re-run after a
 * restart only sees what is left. A failed file is skipped for this pass and
 * retried by the next one.
 */
export async function runConvertAlacToFlac(job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  if (!alacConversionEnabled()) {
    context.updateCommandDescription({ progress: 100, description: "ALAC to FLAC conversion is off (or Write media tags is off)" });
    return;
  }
  const meta: DiskAdmissionMeta = { role: "other", commandId: job.id, reason: "convert ALAC to FLAC" };
  const total = countAlacTrackFiles();
  let cursor = 0;
  let done = 0;
  let converted = 0;
  let skipped = 0;
  const failures: string[] = [];
  const convertedPaths: string[] = [];
  for (;;) {
    const ids = listAlacTrackFileIds(cursor, PAGE);
    if (ids.length === 0) break;
    for (const id of ids) {
      if (cancelled(job)) throw new Error("ALAC to FLAC conversion cancelled");
      cursor = id;
      context.updateCommandDescription({ progress: progress(done, total), description: `Converting ALAC to FLAC (${done + 1}/${total})` });
      try {
        const outcome = await convertLibraryAlacFile(id, meta, { isCancelled: () => cancelled(job) });
        if (outcome.status === "converted") {
          converted += 1;
          convertedPaths.push(outcome.filePath);
        } else {
          skipped += 1;
        }
      } catch (error) {
        if (cancelled(job)) throw error;
        failures.push(`#${id}: ${errorText(error)}`);
        console.warn(`[ConvertAlacToFlac] TrackFiles #${id}: ${errorText(error)}`);
      }
      done += 1;
      await context.yieldToEventLoop?.();
    }
  }
  if (convertedPaths.length > 0) void notifyMediaServersForPaths(convertedPaths, "convert");
  context.updateCommandDescription({
    progress: 100,
    description: `Converted ${converted} ALAC file(s) to FLAC, ${skipped} left as is, ${failures.length} failed`
      + (failures.length > 0 ? ` (first: ${failures[0]})` : ""),
  });
}

/**
 * Library pass: measure ReplayGain for every edition with a stereo track that
 * has no album gain yet, one album at a time, in the idle I/O class.
 */
export async function runBackfillReplayGain(job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  if (!replayGainBackfillEnabled()) {
    context.updateCommandDescription({ progress: 100, description: "ReplayGain tagging is off" });
    return;
  }
  const meta: DiskAdmissionMeta = { role: "other", commandId: job.id, reason: "measure ReplayGain" };
  const total = countPendingReplayGainAlbums();
  let cursor = 0;
  let albums = 0;
  let files = 0;
  const failures: string[] = [];
  for (let editionId = nextPendingReplayGainAlbum(cursor); editionId !== null; editionId = nextPendingReplayGainAlbum(cursor)) {
    if (cancelled(job)) throw new Error("ReplayGain backfill cancelled");
    cursor = editionId;
    context.updateCommandDescription({
      progress: progress(albums + failures.length, total),
      description: `Measuring ReplayGain (${albums + failures.length + 1}/${total} albums)`,
    });
    try {
      files += await backfillAlbumReplayGain(editionId, meta, () => cancelled(job));
      albums += 1;
    } catch (error) {
      if (cancelled(job)) throw error;
      failures.push(`edition ${editionId}: ${errorText(error)}`);
      console.warn(`[BackfillReplayGain] Edition ${editionId}: ${errorText(error)}`);
    }
    await context.yieldToEventLoop?.();
    await new Promise((resolve) => setTimeout(resolve, REPLAYGAIN_ALBUM_PAUSE_MS));
  }
  context.updateCommandDescription({
    progress: 100,
    description: `Measured ReplayGain for ${files} file(s) on ${albums} album(s), ${failures.length} album(s) failed`
      + (failures.length > 0 ? ` (first: ${failures[0]})` : ""),
  });
}

export async function runCheckFlacCompression(_job: CommandModel, context: SchedulerMaintenanceHandlerContext): Promise<void> {
  context.updateCommandDescription({ progress: 10, description: "Sampling library FLAC files" });
  const report = buildFlacCompressionReport();
  context.updateCommandDescription({ progress: 100, description: report.summary });
}
