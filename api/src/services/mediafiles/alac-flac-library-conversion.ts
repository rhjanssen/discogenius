import fs from "node:fs";
import path from "node:path";
import { db, withSqliteWriteGate } from "../../database.js";
import { withAlbumFolder, withHddIoPermit, type DiskAdmissionMeta } from "../commands/disk-admission.js";
import { encodeAlacAsFlac, probeConvertibleAlac, readCarriedReplayGain } from "./alac-flac-encoder.js";
import { AudioTagService, type RetagApplyResult } from "./audio-tag-service.js";
import {
  assertUnchanged,
  copyIntoPlace,
  filePassScratchRoot,
  stampOf,
  withJobScratch,
} from "./file-pass-pool.js";
import { readFlacStreamInfo } from "./flac-stream-info.js";
import { resolveStoredLibraryPath } from "./library-paths.js";

/** Stereo ALAC track files after `afterId`, in id order. */
export function listAlacTrackFileIds(afterId: number, limit: number): number[] {
  return (db.prepare(`
    SELECT id FROM TrackFiles
    WHERE codec IN ('ALAC', 'alac') AND file_type = 'track' AND library_slot = 'stereo' AND id > ?
    ORDER BY id
    LIMIT ?
  `).all(afterId, limit) as Array<{ id: number }>).map((row) => row.id);
}

export function countAlacTrackFiles(): number {
  return (db.prepare(`
    SELECT COUNT(*) AS count FROM TrackFiles
    WHERE codec IN ('ALAC', 'alac') AND file_type = 'track' AND library_slot = 'stereo'
  `).get() as { count: number }).count;
}

function swapExtension(value: string, extension: string): string {
  const current = path.extname(value);
  return `${current ? value.slice(0, -current.length) : value}${extension}`;
}

type TrackFileRow = {
  id: number;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
  filename: string;
  expected_path: string | null;
  duration: number | null;
};

export type AlacConversionOutcome =
  | { status: "converted"; filePath: string }
  | { status: "skipped"; reason: string };

/** Retag inside the folder lock and HDD permit; persist facts outside the permit. */
export async function retagUnderDiskAdmission(
  folder: string,
  ids: number[],
  meta: DiskAdmissionMeta,
  options: { onlyTagKeys?: ReadonlySet<string> } = {},
): Promise<RetagApplyResult> {
  return withAlbumFolder(folder, meta, async () => {
    const result = await withHddIoPermit(meta, () => AudioTagService.apply(ids, {
      deferPersistence: true,
      onlyTagKeys: options.onlyTagKeys,
    }));
    const facts = result.fileFacts ?? [];
    if (facts.length > 0) {
      await withSqliteWriteGate(() => {
        const update = db.prepare(`UPDATE TrackFiles SET file_size = ?, modified_at = ?, managed_tag_fingerprint = ?,
          verified_at = CURRENT_TIMESTAMP WHERE id = ?`);
        for (const fact of facts) update.run(fact.size, fact.modifiedAt, fact.fingerprint, fact.id);
      }, "retag:file-facts");
    }
    return result;
  });
}

/**
 * Convert one library ALAC file to FLAC beside it (same folder, same stem).
 *
 * HDD-friendly order: copy source once into SSD scratch under the folder lock
 * and HDD permit -> probe, decode, encode at level 8 and verify MD5 in scratch
 * with no lock held -> take folder lock and HDD permit to verify source is
 * unchanged and copy atomically into `<stem>.flac` -> update the TrackFiles
 * row -> delete the ALAC -> write tags. A crash before the row update leaves a
 * FLAC with the same decoded audio; the next run re-encodes, finds that MD5
 * equal, and adopts it. A different file at the target path is never overwritten.
 */
export async function convertLibraryAlacFile(
  fileId: number,
  meta: DiskAdmissionMeta,
  options: { isCancelled?: () => boolean; scratchDir?: string } = {},
): Promise<AlacConversionOutcome> {
  const row = db.prepare(`
    SELECT id, file_path, relative_path, library_root, filename, expected_path, duration
    FROM TrackFiles WHERE id = ?
  `).get(fileId) as TrackFileRow | undefined;
  if (!row) return { status: "skipped", reason: "file row no longer exists" };
  const source = resolveStoredLibraryPath({
    filePath: row.file_path,
    libraryRoot: row.library_root,
    relativePath: row.relative_path,
  });
  if (path.extname(source).toLowerCase() !== ".m4a") return { status: "skipped", reason: "not an .m4a file" };
  const target = swapExtension(source, ".flac");
  const storedTarget = swapExtension(row.file_path, ".flac");
  const owner = db.prepare("SELECT id FROM TrackFiles WHERE file_path IN (?, ?) AND id != ?")
    .get(storedTarget, target, fileId) as { id: number } | undefined;
  if (owner) return { status: "skipped", reason: `${path.basename(target)} belongs to file #${owner.id}` };
  const folder = path.dirname(source);
  const passDir = options.scratchDir ?? path.join(filePassScratchRoot(), "alac-to-flac");

  const converted = await withJobScratch(passDir, async (jobDir) => {
    const scratchSource = path.join(jobDir, "source.m4a");
    const scratchTarget = path.join(jobDir, "output.flac");

    const stamp = await withAlbumFolder(folder, meta, () => withHddIoPermit(meta, async () => {
      if (!fs.existsSync(source)) throw new Error(`Library file is missing: ${source}`);
      const sourceStamp = stampOf(source);
      fs.copyFileSync(source, scratchSource);
      return sourceStamp;
    }));

    const stream = await probeConvertibleAlac(scratchSource);
    if (!stream) return null;
    const replayGain = await readCarriedReplayGain(scratchSource);
    const encoded = await encodeAlacAsFlac(scratchSource, stream, {
      isCancelled: options.isCancelled,
      outputPath: scratchTarget,
      lowPriority: true,
    });

    return withAlbumFolder(folder, meta, async () => {
      const stat = await withHddIoPermit(meta, async () => {
        assertUnchanged(source, stamp);
        if (fs.existsSync(target) && readFlacStreamInfo(target).md5 !== encoded.md5) {
          throw new Error(`Refusing to overwrite ${target}: it holds different audio`);
        }
        copyIntoPlace(encoded.temporaryPath, target);
        return fs.statSync(target);
      });
      const expected = row.expected_path ? swapExtension(row.expected_path, ".flac") : null;
      const bitrate = row.duration && row.duration > 0 ? Math.round((stat.size * 8) / row.duration / 1000) : null;
      // Audio is bit-identical, so an existing measurement stays valid; carried
      // tags fill only what was never measured. Level-8 encoding is already done.
      await withSqliteWriteGate(() => db.transaction(() => {
        const changed = db.prepare(`
          UPDATE TrackFiles SET
            file_path = ?, relative_path = COALESCE(?, relative_path), filename = ?, extension = 'flac', codec = 'FLAC',
            file_size = ?, bitrate = COALESCE(?, bitrate), modified_at = ?, file_hash = NULL,
            managed_tag_fingerprint = NULL,
            flac_level8_checked = 1,
            expected_path = COALESCE(?, expected_path),
            needs_rename = CASE WHEN ? IS NOT NULL AND ? != ? THEN 1 ELSE 0 END,
            replaygain_track_gain = COALESCE(replaygain_track_gain, ?),
            replaygain_track_peak = CASE WHEN replaygain_track_gain IS NULL THEN ? ELSE replaygain_track_peak END,
            replaygain_album_gain = CASE WHEN replaygain_track_gain IS NULL THEN ? ELSE replaygain_album_gain END,
            replaygain_album_peak = CASE WHEN replaygain_track_gain IS NULL THEN ? ELSE replaygain_album_peak END,
            verified_at = CURRENT_TIMESTAMP
          WHERE id = ? AND file_path = ?
        `).run(
          storedTarget,
          row.relative_path ? swapExtension(row.relative_path, ".flac") : null,
          swapExtension(row.filename, ".flac"),
          stat.size,
          bitrate,
          stat.mtime.toISOString(),
          expected,
          expected, expected, storedTarget,
          replayGain?.trackGain ?? null,
          replayGain?.trackPeak ?? null,
          replayGain?.albumGain ?? null,
          replayGain?.albumPeak ?? null,
          fileId,
          row.file_path,
        );
        if (changed.changes !== 1) throw new Error(`TrackFiles #${fileId} changed during ALAC conversion`);
        db.prepare("DELETE FROM UnmappedFiles WHERE file_path IN (?, ?)").run(storedTarget, target);
      })(), "alac-flac:record");
      await withHddIoPermit(meta, async () => fs.rmSync(source, { force: true }));
      return target;
    });
  });
  if (!converted) return { status: "skipped", reason: "not stereo 16/24-bit ALAC" };

  const tagged = await retagUnderDiskAdmission(folder, [fileId], meta);
  if (tagged.errors.length > 0 || tagged.missing > 0) {
    throw new Error(`Converted to FLAC but tag write failed: ${tagged.errors.map((error) => error.error).join("; ") || "file missing"}`);
  }
  return { status: "converted", filePath: converted };
}
