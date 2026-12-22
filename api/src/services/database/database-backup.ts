import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { resolveWorkerEntry } from "../../utils/worker-entry.js";
import { recordDatabaseIntegrity, type DeepDatabaseHealthResult } from "../commands/health.js";
import { DB_PATH } from "../config/bootstrap.js";
import { BACKUPS_DIR, listBackups, newBackupPath } from "./backup-files.js";
import { getRestoreRequest } from "./database-restore.js";
import type { DatabaseIntegrityAudit } from "./database-backup-worker.js";

export const RETAINED_BACKUPS = 7;

function copyAndCheck(targetPath: string): Promise<DatabaseIntegrityAudit> {
  const { entry, workerData } = resolveWorkerEntry(
    import.meta.url, "database-backup-worker", { sourcePath: DB_PATH, targetPath },
  );
  return new Promise((resolve, reject) => {
    const worker = new Worker(entry, { workerData });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Database backup stopped with exit code ${code}`)));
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
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  for (const name of fs.readdirSync(BACKUPS_DIR)) {
    if (name.includes(".db.partial")) fs.rmSync(path.join(BACKUPS_DIR, name), { force: true });
  }

  const startedAt = performance.now();
  const backupPath = newBackupPath();
  const partialPath = `${backupPath}.partial`;
  let audit: DatabaseIntegrityAudit;
  try {
    audit = await copyAndCheck(partialPath);
    fs.renameSync(partialPath, backupPath);
  } catch (error) {
    fs.rmSync(partialPath, { force: true });
    fs.rmSync(`${partialPath}-journal`, { force: true });
    throw error;
  }
  const integrity = recordDatabaseIntegrity(audit, performance.now() - startedAt);

  const toRestore = getRestoreRequest()?.name;
  const expired = integrity.status === "healthy"
    ? listBackups().slice(RETAINED_BACKUPS).filter(({ name }) => name !== toRestore)
    : [];
  for (const { name } of expired) fs.rmSync(path.join(BACKUPS_DIR, name), { force: true });

  console.log(`[Backup] Created database backup at ${backupPath} (${integrity.status}, ${expired.length} old backup(s) pruned).`);
  return { backupPath, prunedCount: expired.length, integrity };
}
