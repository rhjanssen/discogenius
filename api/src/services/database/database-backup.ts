import fsp from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";

import {
  BACKUP_RETENTION_COUNT_DEFAULT,
  BACKUP_RETENTION_DAYS_DEFAULT,
} from "../../contracts/config.js";
import type { BackupContract } from "../../contracts/backups.js";
import { resolveWorkerEntry } from "../../utils/worker-entry.js";
import { recordDatabaseIntegrity, type DeepDatabaseHealthResult } from "../commands/health.js";
import { DB_PATH } from "../config/bootstrap.js";
import { getConfigSection } from "../config/config.js";
import { clearStorageUsageCache } from "../system/storage-usage.js";
import { BACKUPS_DIR, PARTIAL_BACKUP_NAME, listBackupsAsync, newBackupPath } from "./backup-files.js";
import { getRestoreRequest } from "./database-restore.js";
import type { DatabaseIntegrityAudit } from "./database-backup-worker.js";

export const RETAINED_BACKUPS = BACKUP_RETENTION_COUNT_DEFAULT;
export const RETAINED_BACKUP_DAYS = BACKUP_RETENTION_DAYS_DEFAULT;

const PARTIAL_SUFFIXES = ["", "-journal", "-wal", "-shm"] as const;

export function getBackupRetention(): { count: number; days: number } {
  try {
    const config = getConfigSection("backup");
    return {
      count: config.retention_count,
      days: config.retention_days,
    };
  } catch {
    return {
      count: RETAINED_BACKUPS,
      days: RETAINED_BACKUP_DAYS,
    };
  }
}

/**
 * Determine which completed backups should be pruned.
 * Never prunes the newest backup (index 0) or the backup queued for restore.
 */
export function selectExpiredBackups(
  backups: BackupContract[],
  options: {
    maxCount: number;
    maxAgeDays: number;
    protectedName?: string | null;
    nowMs?: number;
  },
): BackupContract[] {
  const maxCount = Math.max(1, Math.floor(options.maxCount));
  const maxAgeMs = options.maxAgeDays > 0 ? options.maxAgeDays * 86_400_000 : 0;
  const nowMs = options.nowMs ?? Date.now();
  return backups.filter((backup, index) => {
    if (index === 0) return false;
    if (options.protectedName && backup.name === options.protectedName) return false;
    if (index >= maxCount) return true;
    if (maxAgeMs > 0) {
      const createdMs = Date.parse(backup.time);
      if (Number.isFinite(createdMs) && nowMs - createdMs > maxAgeMs) return true;
    }
    return false;
  });
}

async function removeStalePartials(): Promise<number> {
  let names: string[];
  try {
    names = await fsp.readdir(BACKUPS_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const stale = names.filter((name) => PARTIAL_BACKUP_NAME.test(name));
  await Promise.all(stale.map((name) => fsp.rm(path.join(BACKUPS_DIR, name), { force: true })));
  return stale.length;
}

function copyAndCheck(targetPath: string): Promise<DatabaseIntegrityAudit> {
  const { entry, workerData } = resolveWorkerEntry(
    import.meta.url, "database-backup-worker", { sourcePath: DB_PATH, targetPath },
  );
  return new Promise((resolve, reject) => {
    const worker = new Worker(entry, { workerData });
    let result: DatabaseIntegrityAudit | undefined;
    let settled = false;
    worker.once("message", (audit: DatabaseIntegrityAudit) => {
      result = audit;
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    // Wait for exit so the worker has closed targetPath before rename/cleanup.
    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      if (result !== undefined && code === 0) resolve(result);
      else reject(new Error(`Database backup stopped with exit code ${code}`));
    });
  });
}

/**
 * Write a checked backup. The check is also the app's deep database check: the
 * copy has the same pages as the live file. Older backups are only removed once
 * this one is known to be good.
 */
export async function backupDatabase(): Promise<{
  backupPath: string;
  prunedCount: number;
  integrity: DeepDatabaseHealthResult;
}> {
  await fsp.mkdir(BACKUPS_DIR, { recursive: true });
  await removeStalePartials();

  const startedAt = performance.now();
  const backupPath = newBackupPath();
  const partialPath = `${backupPath}.partial`;
  let audit: DatabaseIntegrityAudit;
  try {
    audit = await copyAndCheck(partialPath);
    await fsp.rename(partialPath, backupPath);
  } catch (error) {
    await Promise.all(PARTIAL_SUFFIXES.map((suffix) => fsp.rm(`${partialPath}${suffix}`, { force: true })));
    clearStorageUsageCache();
    throw error;
  }

  // Clean up any leftover .partial sidecars once the backup is finalized.
  await removeStalePartials();

  const integrity = recordDatabaseIntegrity(audit, performance.now() - startedAt);

  const retention = getBackupRetention();
  const expired = integrity.status === "healthy"
    ? selectExpiredBackups(await listBackupsAsync(), {
      maxCount: retention.count,
      maxAgeDays: retention.days,
      protectedName: getRestoreRequest()?.name,
    })
    : [];
  await Promise.all(expired.map(({ name }) => fsp.rm(path.join(BACKUPS_DIR, name), { force: true })));
  clearStorageUsageCache();

  console.log(`[Backup] Created database backup at ${backupPath} (${integrity.status}, ${expired.length} old backup(s) pruned).`);
  return { backupPath, prunedCount: expired.length, integrity };
}
