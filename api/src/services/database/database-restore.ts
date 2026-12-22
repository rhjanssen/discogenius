import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

import { BASE_SCHEMA_VERSION } from "../../database/schema/version.js";
import type { BackupRestoreContract } from "../../contracts/backups.js";
import { DB_PATH } from "../config/bootstrap.js";
import { BACKUPS_DIR, backupFile, newBackupPath } from "./backup-files.js";

/**
 * Names the backup the next start puts back. Threads and prepared statements
 * all over the app use the open database, so it is only replaced before it is
 * opened. Someone whose app no longer starts can write this file by hand.
 */
const REQUEST_PATH = path.join(BACKUPS_DIR, "restore.json");

export function getRestoreRequest(): BackupRestoreContract | null {
  try {
    const request = JSON.parse(fs.readFileSync(REQUEST_PATH, "utf-8")) as Partial<BackupRestoreContract>;
    return typeof request.name === "string" ? { name: request.name, error: request.error ?? null } : null;
  } catch {
    return null;
  }
}

const saveRequest = (request: BackupRestoreContract) => fs.writeFileSync(REQUEST_PATH, JSON.stringify(request));

/** Throws when this version of the app cannot use the backup. */
function assertUsable(filePath: string): void {
  const backup = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const version = backup.pragma("user_version", { simple: true });
    if (version !== BASE_SCHEMA_VERSION) {
      throw new Error(`This backup has database version ${version}, and this version of Discogenius needs ${BASE_SCHEMA_VERSION}`);
    }
  } finally {
    backup.close();
  }
}

export function requestRestore(filePath: string): void {
  assertUsable(filePath);
  saveRequest({ name: path.basename(filePath), error: null });
}

export function cancelRestore(): void {
  fs.rmSync(REQUEST_PATH, { force: true });
}

/**
 * Work that was under way when the backup was made. It has long finished or
 * failed since; resuming it would move files that are no longer where it left
 * them.
 */
function dropUnfinishedWork(filePath: string): void {
  const copy = new Database(filePath);
  try {
    copy.transaction(() => {
      for (const journal of ["FileMutationJournal", "LibraryCleanupJournal", "ArtworkMutationJournal"]) {
        copy.exec(`DELETE FROM ${journal}`);
      }
      copy.exec("DELETE FROM ArtworkCacheRetirement WHERE phase = 'prepared'");
      copy.exec("DELETE FROM DownloadQueue; DELETE FROM commands WHERE status IN ('queued', 'started')");
    })();
  } finally {
    copy.close();
  }
}

/**
 * Puts the copy in place of the current database, which becomes a backup
 * itself, so a restore can be undone. When a step fails the current one returns.
 */
function swapIn(copy: string): void {
  if (fs.existsSync(DB_PATH)) {
    try {
      const current = new Database(DB_PATH);
      try { current.pragma("wal_checkpoint(TRUNCATE)"); } finally { current.close(); }
    } catch (error) {
      console.warn("[Restore] The current database is damaged; it is kept as it is:", error);
    }
  }
  fs.rmSync(`${DB_PATH}-shm`, { force: true });
  const kept = newBackupPath();
  const moved: Array<[from: string, to: string]> = [];
  try {
    for (const [from, to] of [[`${DB_PATH}-wal`, `${kept}-wal`], [DB_PATH, kept], [copy, DB_PATH]]) {
      if (from !== copy && !fs.existsSync(from)) continue;
      fs.renameSync(from, to);
      moved.push([from, to]);
    }
  } catch (error) {
    for (const [from, to] of moved.reverse()) fs.renameSync(to, from);
    throw error;
  }
}

let restored = false;

/** Whether this start put a backup back. The files on disk are then newer than the database. */
export const startedFromBackup = () => restored;

/**
 * Puts the requested backup back, just before the database is opened.
 * The request stays until the end, so a crash halfway is started again. When it
 * fails the app starts with the database it had.
 */
export function restoreRequestedBackup(): void {
  const request = getRestoreRequest();
  if (!request || request.error) return;
  const copy = `${DB_PATH}.restoring`;
  const removeCopy = () => {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) fs.rmSync(copy + suffix, { force: true });
  };
  try {
    const source = backupFile(request.name);
    if (!source) throw new Error("The backup is no longer there");
    console.log(`[Restore] Putting back ${request.name}. This can take a few minutes for a large database.`);
    assertUsable(source);
    removeCopy();
    fs.copyFileSync(source, copy);
    dropUnfinishedWork(copy);
    swapIn(copy);
    cancelRestore();
    restored = true;
    console.log(`[Restore] ${request.name} is in use.`);
  } catch (error) {
    console.error("[Restore] Failed:", error);
    removeCopy();
    saveRequest({ name: request.name, error: error instanceof Error ? error.message : String(error) });
  }
}
