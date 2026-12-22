import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { resolveWorkerEntry } from "../../utils/worker-entry.js";
import { recordDatabaseIntegrity, type DeepDatabaseHealthResult } from "../commands/health.js";
import { CONFIG_DIR, DB_PATH } from "../config/bootstrap.js";
import type { DatabaseIntegrityAudit } from "./database-backup-worker.js";

const RETAINED_BACKUPS = 7;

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
  const backupsDir = path.join(CONFIG_DIR, "Backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const listBackups = () => fs.readdirSync(backupsDir).filter((name) => name.startsWith("discogenius_backup_"));
  for (const name of listBackups()) {
    if (name.includes(".db.partial")) fs.rmSync(path.join(backupsDir, name), { force: true });
  }

  const startedAt = performance.now();
  const backupPath = path.join(backupsDir, `discogenius_backup_${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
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

  // The names carry the timestamp, so name order is age order.
  const expired = integrity.status === "healthy"
    ? listBackups().filter((name) => name.endsWith(".db")).sort().reverse().slice(RETAINED_BACKUPS)
    : [];
  for (const name of expired) fs.rmSync(path.join(backupsDir, name), { force: true });

  console.log(`[Backup] Created database backup at ${backupPath} (${integrity.status}, ${expired.length} old backup(s) pruned).`);
  return { backupPath, prunedCount: expired.length, integrity };
}
