import fs from "node:fs";
import path from "node:path";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";
import { db, runGatedChunkedWrite, withSqliteWriteGate } from "../../database.js";
import { getConfigSection } from "../config/config.js";
import type { ResolvedLyrics } from "../extras/lyrics/lyric-service.js";
import { withAlbumFolder, withHddIoPermit, type DiskAdmissionMeta } from "../commands/disk-admission.js";
import { encodeLosslessAsFlac, probeLosslessSource, readCarriedReplayGain } from "./lossless-flac-encoder.js";
import { AudioTagService, syncTrackArtistCredits, type RetagApplyResult } from "./audio-tag-service.js";
import {
  assertUnchanged,
  stampOf,
} from "./file-pass-pool.js";
import { readFlacStreamInfo } from "./flac-stream-info.js";
import { resolveStoredLibraryPath } from "./library-paths.js";
import {
  FLAC_LEVEL8_PENDING_SQL,
  LOSSLESS_SOURCE_PENDING_SQL,
} from "../../database/schema/track-file-byte-facts.js";

const PENDING_PAGE = 100;

/**
 * Pending files one album edition at a time, in id order of each album's first
 * pending file. A pass hands each worker a whole album, so workers never queue
 * on each other's album folder lock. A file without an edition is its own
 * group. Reads one page of ids at a time; the partial index keeps it off a
 * TrackFiles scan.
 */
function* pendingFilesByAlbum(pendingSql: string, indexName: string): Generator<number[]> {
  const page = db.prepare(`SELECT id, album_edition_id FROM TrackFiles INDEXED BY ${indexName} WHERE ${pendingSql} AND id > ? ORDER BY id LIMIT ?`);
  const siblings = db.prepare(`SELECT id FROM TrackFiles WHERE album_edition_id = ? AND ${pendingSql} ORDER BY id`);
  const startedEditions = new Set<number>();
  let cursor = 0;
  for (;;) {
    const rows = page.all(cursor, PENDING_PAGE) as Array<{ id: number; album_edition_id: number | null }>;
    if (rows.length === 0) return;
    cursor = rows[rows.length - 1].id;
    for (const row of rows) {
      if (row.album_edition_id == null) {
        yield [row.id];
        continue;
      }
      if (startedEditions.has(row.album_edition_id)) continue;
      startedEditions.add(row.album_edition_id);
      yield (siblings.all(row.album_edition_id) as Array<{ id: number }>).map((sibling) => sibling.id);
    }
  }
}

/** Stereo lossless non-FLAC track files, grouped per album edition. */
export function pendingLosslessSourceAlbums(): Generator<number[]> {
  return pendingFilesByAlbum(LOSSLESS_SOURCE_PENDING_SQL, "idx_track_files_lossless_source");
}

export function countLosslessSourceFiles(): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM TrackFiles INDEXED BY idx_track_files_lossless_source WHERE ${LOSSLESS_SOURCE_PENDING_SQL}`)
    .get() as { count: number }).count;
}

/** FLAC track files no trial encode has looked at yet, grouped per album edition. */
export function pendingUncheckedFlacAlbums(): Generator<number[]> {
  return pendingFilesByAlbum(FLAC_LEVEL8_PENDING_SQL, "idx_track_files_flac_level8_pending");
}

export function countUncheckedFlacFiles(): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM TrackFiles INDEXED BY idx_track_files_flac_level8_pending WHERE ${FLAC_LEVEL8_PENDING_SQL}`)
    .get() as { count: number }).count;
}

/**
 * Level 8 is worth a rewrite only when it saves more than
 * `flac_recompress_min_saving_percent` of the file or more than
 * `flac_recompress_min_saving_kb`.
 */
export function recompressWorthIt(originalBytes: number, level8Bytes: number): boolean {
  const quality = getConfigSection("quality");
  const saved = originalBytes - level8Bytes;
  if (saved <= 0) return false;
  const percent = quality.flac_recompress_min_saving_percent ?? 0.5;
  const kib = quality.flac_recompress_min_saving_kb ?? 1024;
  return (saved / originalBytes) * 100 > percent || saved > kib * 1024;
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

export type LosslessFileOutcome =
  | { status: "converted" | "recompressed"; filePath: string; savedBytes: number }
  | { status: "damaged"; error: string }
  | { status: "skipped"; reason: string };

/** True for unrepairable ffmpeg decode failures after `alacfix`, not I/O or timeouts. */
export function isUnrepairableDecodeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /^ffmpeg .+ decode failed \(/i.test(message);
}

type AlbumRetagSession = ReturnType<typeof AudioTagService.createRetagSession>;

/**
 * Retag inside the folder lock and HDD permit; persist facts outside the permit.
 * An album `retagSession` shares its cover work across calls; its owner has
 * already synced the track credits and closes it.
 */
export async function retagUnderDiskAdmission(
  folder: string,
  ids: number[],
  meta: DiskAdmissionMeta,
  options: { onlyTagKeys?: ReadonlySet<string>; lyricsByFileId?: Map<number, ResolvedLyrics | null>; retagSession?: never }
    | { retagSession: AlbumRetagSession; onlyTagKeys?: never; lyricsByFileId?: never } = {},
): Promise<RetagApplyResult> {
  // Refresh published MusicBrainz credits before taking folder lock or HDD
  // permit: TrackArtistCreditSync acquires the SQLite write gate, which must
  // never run while an HDD permit is held.
  if (!options.retagSession) await syncTrackArtistCredits(ids);
  return withAlbumFolder(folder, meta, async () => {
    const result = await withHddIoPermit(meta, () => options.retagSession
      ? options.retagSession.apply(ids, { deferPersistence: true })
      : AudioTagService.apply(ids, {
        deferPersistence: true,
        trackCreditsSynced: true,
        onlyTagKeys: options.onlyTagKeys,
        lyricsByFileId: options.lyricsByFileId,
      }));
    const facts = result.fileFacts ?? [];
    if (facts.length > 0) {
      const update = db.prepare(`UPDATE TrackFiles SET file_size = ?, modified_at = ?, managed_tag_fingerprint = ?,
        verified_at = CURRENT_TIMESTAMP WHERE id = ?`);
      await runGatedChunkedWrite(facts, (fact) => {
        update.run(fact.size, fact.modifiedAt, fact.fingerprint, fact.id);
      }, 20, "retag:file-facts");
    }
    return result;
  });
}

export type AlbumRetag = {
  session: AlbumRetagSession;
  /** Runs before each converted file's retag takes the folder lock; the album owner syncs credits and warms covers once here. */
  prepare: () => Promise<void>;
};

/**
 * Store one library lossless file as FLAC level 8 beside it (same folder,
 * same stem), or recompress a FLAC in place when level 8 saves enough.
 *
 * HDD-friendly order: copy the source once into SSD scratch under the folder
 * lock and HDD permit -> decode, encode at level 8, verify the decoded MD5 and
 * carry tags in scratch with no lock held -> take the folder lock and HDD
 * permit to check the source is unchanged and copy the result atomically into
 * place -> update the TrackFiles row -> delete the old source -> write tags.
 * A crash before the row update leaves a FLAC with the same decoded audio; the
 * next run re-encodes, finds the MD5 equal, and adopts it. A different file at
 * the target path is never overwritten.
 */
export async function convertLibraryLosslessFile(
  fileId: number,
  meta: DiskAdmissionMeta,
  options: { isCancelled?: () => boolean; scratchDir?: string; albumRetag?: AlbumRetag } = {},
): Promise<LosslessFileOutcome> {
  const row = db.prepare(`
    SELECT id, file_path, relative_path, library_root, filename, expected_path, duration
    FROM TrackFiles WHERE id = ? AND file_type = 'track' AND library_slot = 'stereo'
  `).get(fileId) as TrackFileRow | undefined;
  if (!row) return { status: "skipped", reason: "not a stereo track file" };
  const source = resolveStoredLibraryPath({
    filePath: row.file_path,
    libraryRoot: row.library_root,
    relativePath: row.relative_path,
  });
  const recompress = path.extname(source).toLowerCase() === ".flac";
  if (recompress && getConfigSection("quality").recompress_flac_level8 !== true) {
    return { status: "skipped", reason: "FLAC recompress is off" };
  }
  if (!fs.existsSync(source)) throw new Error(`Library file is missing: ${source}`);
  // Header probe in place: an AAC .m4a or an Atmos stream is never copied.
  const stream = await probeLosslessSource(source, { includeFlac: recompress });
  if (!stream) return { status: "skipped", reason: "not stereo 16/24-bit integer lossless audio" };

  const target = recompress ? source : swapExtension(source, ".flac");
  const storedTarget = recompress ? row.file_path : swapExtension(row.file_path, ".flac");
  if (!recompress) {
    const owner = db.prepare("SELECT id FROM TrackFiles WHERE file_path IN (?, ?) AND id != ?")
      .get(storedTarget, target, fileId) as { id: number } | undefined;
    if (owner) return { status: "skipped", reason: `${path.basename(target)} belongs to file #${owner.id}` };
  }
  const folder = path.dirname(source);
  const stamp = stampOf(source);
  const replayGain = recompress ? null : await readCarriedReplayGain(source);
  // Encode directly to a hidden temp file next to `target` (same dataset) so
  // replacement is an atomic same-filesystem rename with zero config/tmp churn.
  let encoded: Awaited<ReturnType<typeof encodeLosslessAsFlac>>;
  try {
    encoded = await encodeLosslessAsFlac(source, stream, {
      isCancelled: options.isCancelled,
      lowPriority: true,
    });
  } catch (error) {
    if (!options.isCancelled?.() && isUnrepairableDecodeError(error)) {
      const reason = error instanceof Error ? error.message : String(error);
      await withSqliteWriteGate(() => {
        db.prepare(`
          UPDATE TrackFiles
          SET damage_reason = ?, damaged_at = CURRENT_TIMESTAMP
          WHERE id = ? AND file_path = ? AND file_size IS ?
        `).run(reason.slice(0, 500), fileId, row.file_path, stamp.size);
      }, "lossless:damaged");
      return { status: "damaged", error: reason };
    }
    throw error;
  }

  let written: { filePath: string; savedBytes: number } | null = null;
  try {
    const encodedSize = fs.statSync(encoded.temporaryPath).size;

    if (recompress && !recompressWorthIt(stamp.size, encodedSize)) {
      fs.rmSync(encoded.temporaryPath, { force: true });
      await withSqliteWriteGate(() => db.prepare(`UPDATE TrackFiles SET flac_level8_checked = 1
        WHERE id = ? AND file_path = ? AND file_size IS ?`).run(fileId, row.file_path, stamp.size), "flac-level8:checked");
      return { status: "skipped", reason: "level 8 saves less than the threshold" };
    }

    written = await withAlbumFolder(folder, meta, async () => {
      const stat = await withHddIoPermit(meta, async () => {
        assertUnchanged(source, stamp);
        if (!recompress && fs.existsSync(target) && readFlacStreamInfo(target).md5 !== encoded.md5) {
          throw new Error(`Refusing to overwrite ${target}: it holds different audio`);
        }
        const fd = fs.openSync(encoded.temporaryPath, "r+");
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(encoded.temporaryPath, target);
        libraryFoldersChanged(folder);
        return fs.statSync(target);
      });
      const bitrate = row.duration && row.duration > 0 ? Math.round((stat.size * 8) / row.duration) : null;
      if (recompress) {
        // Same path, same decoded audio: ReplayGain and the managed tags stay valid.
        await withSqliteWriteGate(() => {
          const changed = db.prepare(`UPDATE TrackFiles SET file_size = ?, bitrate = COALESCE(?, bitrate), modified_at = ?,
            file_hash = NULL, flac_level8_checked = 1, verified_at = CURRENT_TIMESTAMP WHERE id = ? AND file_path = ?`)
            .run(stat.size, bitrate, stat.mtime.toISOString(), fileId, row.file_path);
          if (changed.changes !== 1) throw new Error(`TrackFiles #${fileId} changed during FLAC recompress`);
        }, "flac-level8:record");
        return { filePath: target, savedBytes: stamp.size - stat.size };
      }
      const expected = row.expected_path ? swapExtension(row.expected_path, ".flac") : null;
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
            needs_rename = CASE WHEN ? IS NULL THEN needs_rename ELSE ? != ? END,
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
        if (changed.changes !== 1) throw new Error(`TrackFiles #${fileId} changed during lossless conversion`);
        db.prepare("DELETE FROM UnmappedFiles WHERE file_path IN (?, ?)").run(storedTarget, target);
      })(), "lossless-flac:record");
      await withHddIoPermit(meta, async () => fs.rmSync(source, { force: true }));
      return { filePath: target, savedBytes: stamp.size - stat.size };
    });
  } finally {
    if (fs.existsSync(encoded.temporaryPath)) {
      fs.rmSync(encoded.temporaryPath, { force: true });
    }
  }
  if (!written) return { status: "skipped", reason: "level 8 saves less than the threshold" };
  if (recompress) return { status: "recompressed", ...written };

  await options.albumRetag?.prepare();
  const tagged = await retagUnderDiskAdmission(folder, [fileId], meta, options.albumRetag ? { retagSession: options.albumRetag.session } : {});
  if (tagged.errors.length > 0 || tagged.missing > 0) {
    throw new Error(`Converted to FLAC but tag write failed: ${tagged.errors.map((error) => error.error).join("; ") || "file missing"}`);
  }
  return { status: "converted", ...written };
}

/**
 * Manual import lands the file as delivered; with "Always store lossless
 * audio as FLAC" on, each imported lossless file is converted right after.
 * A failure leaves the imported file as is for the daily pass to retry.
 */
export async function storeImportedFilesAsFlac(fileIds: readonly number[], meta: DiskAdmissionMeta): Promise<number> {
  let converted = 0;
  for (const fileId of fileIds) {
    const isSource = db.prepare(`SELECT 1 FROM TrackFiles WHERE id = ? AND ${LOSSLESS_SOURCE_PENDING_SQL}`).get(fileId);
    if (!isSource) continue;
    try {
      const outcome = await convertLibraryLosslessFile(fileId, meta);
      if (outcome.status === "converted") converted += 1;
    } catch (error) {
      console.warn(`[ManualImport] TrackFiles #${fileId} kept as imported: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return converted;
}
