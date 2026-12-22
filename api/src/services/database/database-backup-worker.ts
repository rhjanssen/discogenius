/**
 * Copies the live database and checks the copy, on a thread of its own.
 *
 * Both steps are one long native call on a large catalogue. On a command
 * worker they stopped the lease heartbeat, and a check of the live file kept a
 * read snapshot open for as long as it ran, so the WAL could not be reset.
 * Only the copy needs a snapshot; the check reads a file nobody else uses.
 */
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

export interface DatabaseIntegrityAudit {
  quickCheck: string[];
  foreignKeyViolationCount: number;
  foreignKeySample: Array<Record<string, unknown>>;
}

function auditCopy(copy: Database.Database): DatabaseIntegrityAudit {
  const audit: DatabaseIntegrityAudit = { quickCheck: [], foreignKeyViolationCount: 0, foreignKeySample: [] };
  try {
    // A backup must be one file: without this, opening it creates -wal and -shm.
    copy.pragma("journal_mode = DELETE");
    audit.quickCheck = (copy.pragma("quick_check") as Array<Record<string, unknown>>)
      .flatMap((row) => Object.values(row).map(String));
    for (const row of copy.prepare("SELECT * FROM pragma_foreign_key_check").iterate() as Iterable<Record<string, unknown>>) {
      audit.foreignKeyViolationCount += 1;
      if (audit.foreignKeySample.length < 20) audit.foreignKeySample.push(row);
    }
  } catch (error) {
    // SQLite throws instead of reporting when the damage stops the check itself.
    audit.quickCheck.push(`check stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  return audit;
}

const { sourcePath, targetPath } = workerData as { sourcePath: string; targetPath: string };

const source = new Database(sourcePath, { fileMustExist: true });
try {
  // SQLite restarts a backup when another connection writes between two steps.
  // One step for all pages reads a single snapshot, so it always finishes.
  await source.backup(targetPath, { progress: () => 0x7fffffff });
} finally {
  source.close();
}

const copy = new Database(targetPath, { fileMustExist: true });
try {
  parentPort!.postMessage(auditCopy(copy));
} finally {
  copy.close();
}
