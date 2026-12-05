import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { db, withSqliteWriteGate } from "../../database.js";
import { getConfigSection } from "../config/config.js";
import { withAlbumFolders, withHddIoPermit, type DiskAdmissionMeta } from "../commands/disk-admission.js";
import {
  assertUnchanged,
  backgroundCommand,
  filePassScratchRoot,
  stampOf,
  withJobScratch,
} from "./file-pass-pool.js";
import { resolveStoredLibraryPath } from "./library-paths.js";
import { retagUnderDiskAdmission } from "./alac-flac-library-conversion.js";

export const REPLAYGAIN_TAG_KEYS: ReadonlySet<string> = new Set([
  "replaygain_track_gain",
  "replaygain_track_peak",
  "replaygain_album_gain",
  "replaygain_album_peak",
]);

/** A stereo track file still waiting for an album measurement (partial index). */
const PENDING = `replaygain_album_gain IS NULL AND file_type = 'track' AND library_slot = 'stereo'
  AND album_edition_id IS NOT NULL`;

export interface ReplayGainMeasurement {
  trackGain: number;
  trackPeak: number;
  albumGain: number;
  albumPeak: number;
}

export function replayGainBackfillEnabled(): boolean {
  return getConfigSection("metadata").embed_replaygain !== false;
}

export function countPendingReplayGainAlbums(): number {
  return (db.prepare(`SELECT COUNT(DISTINCT album_edition_id) AS count FROM TrackFiles WHERE ${PENDING}`)
    .get() as { count: number }).count;
}

export function countPendingReplayGainFiles(): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM TrackFiles WHERE ${PENDING}`)
    .get() as { count: number }).count;
}

export function nextPendingReplayGainAlbum(afterEditionId: number): number | null {
  const row = db.prepare(`SELECT MIN(album_edition_id) AS id FROM TrackFiles WHERE ${PENDING} AND album_edition_id > ?`)
    .get(afterEditionId) as { id: number | null };
  return row.id;
}

function rsgainBinary(): string {
  return process.env.RSGAIN_PATH || "rsgain";
}

/**
 * Parse `rsgain custom -a -O` output: one row per input file in input order,
 * then an "Album" row. Columns: Filename, Loudness, Gain (dB), Peak (linear),
 * Peak (dB), Peak Type, Clipping Adjustment.
 */
export function parseRsgainOutput(stdout: string, files: string[]): ReplayGainMeasurement[] {
  const rows = stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => line.split("\t"));
  const [header, ...data] = rows;
  if (!header || header[0] !== "Filename" || data.length !== files.length + 1) {
    throw new Error(`rsgain returned ${Math.max(data.length - 1, 0)} result(s) for ${files.length} file(s)`);
  }
  const number = (value: string | undefined, label: string): number => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error(`rsgain ${label} is not a number: ${value}`);
    return parsed;
  };
  const album = data[files.length];
  if (album[0] !== "Album") throw new Error("rsgain output has no album row");
  const albumGain = number(album[2], "album gain");
  const albumPeak = number(album[3], "album peak");
  return files.map((file, index) => {
    const row = data[index];
    if (row[0] !== path.basename(file)) throw new Error(`rsgain result ${index + 1} is ${row[0]}, expected ${path.basename(file)}`);
    return { trackGain: number(row[2], "track gain"), trackPeak: number(row[3], "track peak"), albumGain, albumPeak };
  });
}

/**
 * EBU R128 track and album measurement, ReplayGain 2.0 (-18 LUFS, sample
 * peak), the rsgain defaults. Scan-only: rsgain's default tag mode writes
 * nothing. Runs in the idle I/O class at the lowest CPU priority so downloads
 * and imports keep the disk.
 */
export async function measureReplayGain(files: string[], isCancelled?: () => boolean): Promise<ReplayGainMeasurement[]> {
  const args = ["custom", "--album", "--output", "--quiet", "--", ...files];
  const [command, commandArgs] = backgroundCommand(rsgainBinary(), args);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(command, commandArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    child.stderr.on("data", (chunk) => { err = `${err}${String(chunk)}`.slice(-8_192); });
    const cancel = isCancelled ? setInterval(() => { if (isCancelled()) child.kill("SIGTERM"); }, 250) : null;
    child.once("error", (error) => { if (cancel) clearInterval(cancel); reject(error); });
    child.once("close", (code, signal) => {
      if (cancel) clearInterval(cancel);
      if (isCancelled?.()) reject(new Error("ReplayGain measurement cancelled"));
      else if (code === 0) resolve(out);
      else reject(new Error(`rsgain failed (${signal || code}): ${err.trim() || "no diagnostic output"}`));
    });
  });
  return parseRsgainOutput(stdout, files);
}

type AlbumFile = { id: number; library_key: number; file_path: string; relative_path: string | null; library_root: string | null };

/**
 * Measure every stereo track of one edition, per library, store the values on
 * TrackFiles, then write only the four ReplayGain tags. The stored values are
 * the checkpoint: a measured album is no longer pending, so a restarted pass
 * continues with the next one. Returns the number of files measured.
 */
export async function backfillAlbumReplayGain(
  editionId: number,
  meta: DiskAdmissionMeta,
  isCancelled?: () => boolean,
  options: { scratchDir?: string } = {},
): Promise<number> {
  const rows = db.prepare(`
    SELECT id, COALESCE(library_id, -1) AS library_key, file_path, relative_path, library_root
    FROM TrackFiles
    WHERE album_edition_id = ? AND file_type = 'track' AND library_slot = 'stereo'
    ORDER BY library_key, id
  `).all(editionId) as AlbumFile[];
  const byLibrary = new Map<number, AlbumFile[]>();
  for (const row of rows) byLibrary.set(row.library_key, [...(byLibrary.get(row.library_key) ?? []), row]);
  const passDir = options.scratchDir ?? path.join(filePassScratchRoot(), "replaygain");

  let measured = 0;
  for (const files of byLibrary.values()) {
    const paths = files.map((file) => resolveStoredLibraryPath({
      filePath: file.file_path,
      libraryRoot: file.library_root,
      relativePath: file.relative_path,
    }));
    const folders = [...new Set(paths.map((file) => path.dirname(file)))];
    const { results, stamps } = await withJobScratch(passDir, async (jobDir) => {
      const scratchPaths = paths.map((file, index) => path.join(jobDir, `${String(index).padStart(4, "0")}-${path.basename(file)}`));
      const sourceStamps = await withAlbumFolders(folders, meta, () => withHddIoPermit(meta, async () => {
        const missing = paths.find((file) => !fs.existsSync(file));
        if (missing) throw new Error(`Library file is missing: ${missing}`);
        const collected = paths.map((file) => stampOf(file));
        paths.forEach((file, index) => fs.copyFileSync(file, scratchPaths[index]));
        return collected;
      }));
      const measurements = await measureReplayGain(scratchPaths, isCancelled);
      return { results: measurements, stamps: sourceStamps };
    });
    paths.forEach((file, index) => assertUnchanged(file, stamps[index]));
    await withSqliteWriteGate(() => db.transaction(() => {
      const update = db.prepare(`UPDATE TrackFiles SET replaygain_track_gain = ?, replaygain_track_peak = ?,
        replaygain_album_gain = ?, replaygain_album_peak = ? WHERE id = ? AND file_path = ?`);
      files.forEach((file, index) => {
        const value = results[index];
        update.run(value.trackGain, value.trackPeak, value.albumGain, value.albumPeak, file.id, file.file_path);
      });
    })(), "replaygain:measured");
    measured += files.length;

    const ids = files.map((file) => file.id);
    for (const folder of folders) {
      const inFolder = ids.filter((_, index) => path.dirname(paths[index]) === folder);
      const tagged = await retagUnderDiskAdmission(folder, inFolder, meta, { onlyTagKeys: REPLAYGAIN_TAG_KEYS });
      if (tagged.errors.length > 0) {
        throw new Error(`ReplayGain measured but tag write failed: ${tagged.errors.map((error) => error.error).join("; ")}`);
      }
    }
  }
  return measured;
}
