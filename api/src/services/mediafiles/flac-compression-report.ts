import fs from "node:fs";
import { db } from "../../database.js";
import { readFlacStreamInfo } from "./flac-stream-info.js";
import { resolveStoredLibraryPath } from "./library-paths.js";

export const FLAC_REPORT_SAMPLE_SIZE = 500;
/** Share of lightly compressed files at which re-encoding is worth proposing. */
const RECOMMEND_SHARE = 0.5;

export interface FlacCompressionReport {
  libraryFlacFiles: number;
  sampled: number;
  unreadable: number;
  byMaxBlockSize: Record<string, number>;
  byVendor: Record<string, number>;
  lightlyCompressed: number;
  recommendRecompress: boolean;
  summary: string;
}

/**
 * libFLAC levels 0-2 use 1152-sample blocks; 3-8 use 4096. Encoders older
 * than libFLAC 1.2 (2007) predate most of today's level-8 gains.
 */
export function isLightlyCompressed(maxBlockSize: number, vendor: string | null): boolean {
  if (maxBlockSize > 0 && maxBlockSize <= 1152) return true;
  const version = /libFLAC (\d+)\.(\d+)/.exec(vendor ?? "");
  return Boolean(version && (Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 2)));
}

function vendorLabel(vendor: string | null): string {
  if (!vendor) return "(none)";
  return vendor.replace(/\s+\d{8}$/, "").trim() || "(none)";
}

function increment(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * Read STREAMINFO and the vendor string of an evenly spread sample of library
 * FLACs. Metadata blocks only; audio frames are never read and nothing is
 * written.
 */
export function buildFlacCompressionReport(sampleSize = FLAC_REPORT_SAMPLE_SIZE): FlacCompressionReport {
  const total = (db.prepare(`SELECT COUNT(*) AS count FROM TrackFiles
    WHERE codec IN ('FLAC', 'flac') AND file_type = 'track'`).get() as { count: number }).count;
  const step = Math.max(1, Math.floor(total / sampleSize));
  const rows = db.prepare(`
    SELECT file_path, relative_path, library_root FROM (
      SELECT file_path, relative_path, library_root, ROW_NUMBER() OVER (ORDER BY id) AS ordinal
      FROM TrackFiles WHERE codec IN ('FLAC', 'flac') AND file_type = 'track'
    ) WHERE (ordinal - 1) % ? = 0
    LIMIT ?
  `).all(step, sampleSize) as Array<{ file_path: string; relative_path: string | null; library_root: string | null }>;

  const report: FlacCompressionReport = {
    libraryFlacFiles: total,
    sampled: 0,
    unreadable: 0,
    byMaxBlockSize: {},
    byVendor: {},
    lightlyCompressed: 0,
    recommendRecompress: false,
    summary: "",
  };
  for (const row of rows) {
    const filePath = resolveStoredLibraryPath({ filePath: row.file_path, libraryRoot: row.library_root, relativePath: row.relative_path });
    try {
      if (!fs.existsSync(filePath)) throw new Error("missing");
      const info = readFlacStreamInfo(filePath);
      report.sampled += 1;
      increment(report.byMaxBlockSize, String(info.maxBlockSize));
      increment(report.byVendor, vendorLabel(info.vendor));
      if (isLightlyCompressed(info.maxBlockSize, info.vendor)) report.lightlyCompressed += 1;
    } catch {
      report.unreadable += 1;
    }
  }
  const share = report.sampled > 0 ? report.lightlyCompressed / report.sampled : 0;
  report.recommendRecompress = share >= RECOMMEND_SHARE;
  const top = (map: Record<string, number>) => Object.entries(map)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 4)
    .map(([key, count]) => `${key} ×${count}`)
    .join(", ");
  report.summary = report.sampled === 0
    ? `No readable FLAC files to sample (${total} in library, ${report.unreadable} unreadable)`
    : `Sampled ${report.sampled} of ${total} FLAC files: block size ${top(report.byMaxBlockSize)}; `
      + `encoders ${top(report.byVendor)}; ${report.lightlyCompressed} lightly compressed (${Math.round(share * 100)}%). `
      + (report.recommendRecompress
        ? "Most files are lightly compressed; re-encoding at level 8 would save roughly 1-2%."
        : "No re-encoding recommended.");
  return report;
}
