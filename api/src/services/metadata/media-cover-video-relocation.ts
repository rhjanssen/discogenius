import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { db, withSqliteWriteGate } from "../../database.js";
import { acquireMediaFileLocks } from "../mediafiles/media-file-lock.js";
import { fsyncDirectory } from "../mediafiles/media-file-rewrite.js";
import {
  VIDEO_MEDIA_COVER_RELOCATE_END,
  VIDEO_MEDIA_COVER_RELOCATE_PREFIX,
} from "../catalog/catalog-recording-reconciliation.js";
import { getMediaCoverFolder, normalizeMediaCoverEntityId } from "./media-cover-service.js";

async function lstatOrNull(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isLiveRecordingEntityId(entityId: string): boolean {
  if (/^\d+$/.test(entityId)) {
    return Boolean(db.prepare("SELECT 1 FROM Recordings WHERE id = ? LIMIT 1").get(Number(entityId)));
  }
  return Boolean(db.prepare("SELECT 1 FROM Recordings WHERE mbid = ? LIMIT 1").get(entityId));
}

/**
 * Reconcile pending `Videos/{oldId}` -> `Videos/{newId}` cache folder moves
 * recorded transactionally during recording merges.
 *
 * Only renames when the source is no longer a live recording, holds no
 * ArtworkSources row, the target recording exists, and the destination folder
 * is absent. Never deletes covers and never throws on filesystem errors;
 * transient errors keep their pending intent for the next pass or restart.
 */
export async function reconcilePendingVideoMediaCoverFolders(options?: {
  isCancelled?: () => boolean;
  isTimedOut?: () => boolean;
  yieldToEventLoop?: () => Promise<void>;
}): Promise<number> {
  const pending = db.prepare(`
    SELECT key, value FROM config
    WHERE key >= ? AND key < ?
    ORDER BY key ASC
  `).all(VIDEO_MEDIA_COVER_RELOCATE_PREFIX, VIDEO_MEDIA_COVER_RELOCATE_END) as Array<{ key: string; value: string }>;
  if (pending.length === 0) return 0;

  const yieldFn = options?.yieldToEventLoop ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
  const clearPending = async (key: string, expectedValue: string) => {
    await withSqliteWriteGate(
      () => db.prepare("DELETE FROM config WHERE key = ? AND value = ?").run(key, expectedValue),
      "artwork:video-folder-relocate",
    );
  };

  let relocated = 0;
  for (const { key, value: toId } of pending) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.isTimedOut?.()) break;
    await yieldFn();

    const fromId = key.slice(VIDEO_MEDIA_COVER_RELOCATE_PREFIX.length);
    if (
      !fromId
      || !toId
      || fromId === toId
      || normalizeMediaCoverEntityId(fromId) !== fromId
      || normalizeMediaCoverEntityId(toId) !== toId
      || !/^\d+$/.test(toId)
    ) {
      await clearPending(key, toId);
      continue;
    }

    let sourceFolder: string;
    let targetFolder: string;
    try {
      sourceFolder = getMediaCoverFolder(fromId, "Video");
      targetFolder = getMediaCoverFolder(toId, "Video");
    } catch (error) {
      console.warn(`[MediaCover] Ignoring invalid video relocation ${fromId} -> ${toId}:`, error instanceof Error ? error.message : error);
      await clearPending(key, toId);
      continue;
    }

    let release: (() => void) | null = null;
    try {
      release = await acquireMediaFileLocks([sourceFolder, targetFolder]);
      if (isLiveRecordingEntityId(fromId)) {
        console.warn(`[MediaCover] Refusing to relocate live video folder Videos/${fromId} -> Videos/${toId}`);
        await clearPending(key, toId);
        continue;
      }
      if (db.prepare("SELECT 1 FROM ArtworkSources WHERE cover_entity = 'Video' AND entity_id = ? LIMIT 1").get(fromId)) {
        console.warn(`[MediaCover] Refusing to relocate Videos/${fromId}; DB still holds ArtworkSources for it`);
        await clearPending(key, toId);
        continue;
      }
      if (!isLiveRecordingEntityId(toId)) {
        console.warn(`[MediaCover] Skipping relocation Videos/${fromId} -> Videos/${toId}; target recording no longer exists`);
        await clearPending(key, toId);
        continue;
      }

      const sourceStat = await lstatOrNull(sourceFolder);
      if (!sourceStat) {
        await clearPending(key, toId);
        continue;
      }
      if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
        console.warn(`[MediaCover] Refusing to relocate non-directory video cache entry Videos/${fromId}`);
        await clearPending(key, toId);
        continue;
      }
      const targetStat = await lstatOrNull(targetFolder);
      if (targetStat) {
        console.warn(`[MediaCover] Leaving Videos/${fromId} untouched; destination Videos/${toId} already exists`);
        await clearPending(key, toId);
        continue;
      }

      // Guard against a concurrent merge chain rewriting this pending entry (A -> B to A -> C).
      const currentTarget = db.prepare("SELECT value FROM config WHERE key = ?").pluck().get(key);
      if (currentTarget !== toId) continue;

      await fsp.mkdir(path.dirname(targetFolder), { recursive: true });
      await fsp.rename(sourceFolder, targetFolder);
      fsyncDirectory(path.dirname(targetFolder));
      await clearPending(key, toId);
      relocated += 1;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        const stillExists = await lstatOrNull(sourceFolder).catch(() => null);
        if (!stillExists) await clearPending(key, toId);
      } else if (code === "EEXIST" || code === "ENOTEMPTY") {
        console.warn(`[MediaCover] Leaving Videos/${fromId} untouched; destination Videos/${toId} already exists`);
        await clearPending(key, toId);
      } else {
        console.warn(`[MediaCover] Could not relocate Videos/${fromId} -> Videos/${toId}; retrying later:`, error instanceof Error ? error.message : error);
      }
    } finally {
      release?.();
    }
  }
  return relocated;
}
