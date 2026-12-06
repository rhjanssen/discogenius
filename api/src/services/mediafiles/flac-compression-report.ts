import fs from "node:fs";
import path from "node:path";
import { db } from "../../database.js";
import { withAlbumFolder, withHddIoPermit, type DiskAdmissionMeta } from "../commands/disk-admission.js";
import { runPool, withJobScratch } from "./file-pass-pool.js";
import { readFlacStreamInfo } from "./flac-stream-info.js";
import { encodeLosslessAsFlac, probeLosslessSource } from "./lossless-flac-encoder.js";
import { recompressWorthIt } from "./lossless-library-conversion.js";
import { resolveStoredLibraryPath } from "./library-paths.js";

export const FLAC_REPORT_SAMPLE_SIZE = 200;

export interface FlacCompressionReport {
  libraryFlacFiles: number;
  libraryFlacBytes: number;
  sampled: number;
  failed: number;
  sampleBytes: number;
  level8Bytes: number;
  /** Sampled files whose level-8 saving passes the recompress threshold. */
  overThreshold: number;
  /** Saving of the files over the threshold, extrapolated to the library. */
  projectedSavingBytes: number;
  summary: string;
}

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function vendorLabel(vendor: string | null): string {
  return (vendor ?? "").replace(/\s+\d{8}$/, "").trim() || "(none)";
}

/**
 * An evenly spread sample of library FLACs, grouped by encoder vendor and block
 * size so every group is represented, then filled up in id order.
 */
function sampleRows(filePaths: Array<{ id: number; path: string }>, sampleSize: number) {
  const groups = new Map<string, Array<{ id: number; path: string }>>();
  for (const row of filePaths) {
    let key = "unreadable";
    try {
      const info = readFlacStreamInfo(row.path);
      key = `${vendorLabel(info.vendor)}/${info.maxBlockSize}`;
    } catch {
      continue;
    }
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const picked: Array<{ id: number; path: string }> = [];
  const lanes = [...groups.values()];
  for (let round = 0; picked.length < sampleSize && lanes.some((lane) => lane.length > round); round += 1) {
    for (const lane of lanes) {
      if (lane[round] && picked.length < sampleSize) picked.push(lane[round]);
    }
  }
  return picked;
}

/**
 * Measure what `flac -8` really saves: re-encode a sample of library FLACs in
 * scratch (tags and pictures carried, as the recompress would) and compare
 * sizes. Nothing in the library is written.
 */
export async function buildFlacCompressionReport(options: {
  meta: DiskAdmissionMeta;
  scratchDir: string;
  workers: number;
  sampleSize?: number;
  isCancelled?: () => boolean;
}): Promise<FlacCompressionReport> {
  const sampleSize = options.sampleSize ?? FLAC_REPORT_SAMPLE_SIZE;
  const totals = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(file_size), 0) AS bytes FROM TrackFiles
    WHERE codec IN ('FLAC', 'flac') AND file_type = 'track'`).get() as { count: number; bytes: number };
  // Four candidates per sample slot, spread evenly over the id range; only
  // their metadata blocks are read to group them.
  const candidates = Math.min(totals.count, sampleSize * 4);
  const step = Math.max(1, Math.floor(totals.count / Math.max(1, candidates)));
  const rows = (db.prepare(`
    SELECT id, file_path, relative_path, library_root FROM (
      SELECT id, file_path, relative_path, library_root, ROW_NUMBER() OVER (ORDER BY id) AS ordinal
      FROM TrackFiles WHERE codec IN ('FLAC', 'flac') AND file_type = 'track'
    ) WHERE (ordinal - 1) % ? = 0
    LIMIT ?
  `).all(step, candidates) as Array<{ id: number; file_path: string; relative_path: string | null; library_root: string | null }>)
    .map((row) => ({
      id: row.id,
      path: resolveStoredLibraryPath({ filePath: row.file_path, libraryRoot: row.library_root, relativePath: row.relative_path }),
    }));
  const sample = sampleRows(rows, sampleSize);

  const report: FlacCompressionReport = {
    libraryFlacFiles: totals.count,
    libraryFlacBytes: totals.bytes,
    sampled: 0,
    failed: 0,
    sampleBytes: 0,
    level8Bytes: 0,
    overThreshold: 0,
    projectedSavingBytes: 0,
    summary: "",
  };
  let worthItSaving = 0;
  await runPool(sample, options.workers, async (row) => {
    if (options.isCancelled?.()) throw new Error("FLAC compression check cancelled");
    try {
      await withJobScratch(options.scratchDir, async (jobDir) => {
        const scratch = path.join(jobDir, "source.flac");
        await withAlbumFolder(path.dirname(row.path), options.meta, () => withHddIoPermit(options.meta, async () => {
          fs.copyFileSync(row.path, scratch);
        }));
        const stream = await probeLosslessSource(scratch, { includeFlac: true });
        if (!stream) throw new Error("not stereo 16/24-bit FLAC");
        const encoded = await encodeLosslessAsFlac(scratch, stream, {
          outputPath: path.join(jobDir, "level8.flac"),
          lowPriority: true,
          isCancelled: options.isCancelled,
        });
        const before = fs.statSync(scratch).size;
        const after = fs.statSync(encoded.temporaryPath).size;
        report.sampled += 1;
        report.sampleBytes += before;
        report.level8Bytes += after;
        if (recompressWorthIt(before, after)) {
          report.overThreshold += 1;
          worthItSaving += before - after;
        }
      });
    } catch (error) {
      if (options.isCancelled?.()) throw error;
      report.failed += 1;
    }
  });

  if (report.sampled === 0) {
    report.summary = `No FLAC files could be sampled (${totals.count} in library, ${report.failed} failed)`;
    return report;
  }
  const savedShare = (report.sampleBytes - report.level8Bytes) / report.sampleBytes;
  report.projectedSavingBytes = Math.max(0, Math.round((worthItSaving / report.sampleBytes) * totals.bytes));
  report.summary = `Re-encoded ${report.sampled} of ${totals.count} FLAC files at level 8: `
    + `${gib(report.sampleBytes)} became ${gib(report.level8Bytes)} (${(savedShare * 100).toFixed(2)}% smaller). `
    + `${report.overThreshold} of ${report.sampled} pass the recompress threshold; `
    + `projected saving for the library (${gib(totals.bytes)}): ${gib(report.projectedSavingBytes)}.`
    + (report.failed > 0 ? ` ${report.failed} sample file(s) failed.` : "");
  return report;
}
