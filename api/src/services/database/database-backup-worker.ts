/**
 * Copies the live database and checks the copy, on a thread of its own.
 *
 * Both steps are one long native call on a large catalogue. On a command
 * worker they stopped the lease heartbeat, and a check of the live file kept a
 * read snapshot open for as long as it ran, so the WAL could not be reset.
 * Only the copy needs a snapshot; immediately after releasing it, a passive
 * off-thread checkpoint drains accumulated WAL frames without blocking writers.
 * The integrity audit reads a private copy nobody else touches.
 */
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

export interface DatabaseIntegrityAudit {
  quickCheck: string[];
  foreignKeyViolationCount: number;
  foreignKeySample: Array<Record<string, unknown>>;
}

export type BackupPhase =
  | "Copying database"
  | "Checkpointing WAL"
  | "Checking backup integrity"
  | "Checking foreign keys";

export interface BackupProgressUpdate {
  progress: number;
  phase: BackupPhase;
}

export type BackupWorkerMessage =
  | { kind: "progress"; progress: number; phase: BackupPhase }
  | { kind: "done"; audit: DatabaseIntegrityAudit }
  | { kind: "cancelled" };

export type BackupWorkerCommand =
  | { kind: "continue" }
  | { kind: "cancel" };

// Private backup copy has no concurrent writers, so its page cache stays warm
// throughout quick_check and pragma_foreign_key_check instead of thrashing HDD.
const AUDIT_CACHE_SIZE_KIB = -131_072; // 128 MB
const WAL_CHECKPOINT_BUSY_TIMEOUT_MS = 5_000;

if (!parentPort) {
  throw new Error("database-backup-worker must run in a worker thread");
}
const port = parentPort;

function beginPhase(progress: number, phase: BackupPhase): Promise<boolean> {
  return new Promise((resolve) => {
    port.once("message", (command: BackupWorkerCommand) => {
      resolve(command?.kind === "continue");
    });
    port.postMessage({ kind: "progress", progress, phase } satisfies BackupWorkerMessage);
  });
}

function checkpointSourceWal(sourcePath: string): void {
  let connection: Database.Database | undefined;
  try {
    connection = new Database(sourcePath, { fileMustExist: true });
    connection.pragma(`busy_timeout = ${WAL_CHECKPOINT_BUSY_TIMEOUT_MS}`);
    connection.pragma("wal_checkpoint(PASSIVE)");
  } catch (error) {
    console.warn(
      `[Backup] Post-copy WAL checkpoint skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    connection?.close();
  }
}

async function auditCopy(copy: Database.Database): Promise<DatabaseIntegrityAudit | null> {
  const audit: DatabaseIntegrityAudit = { quickCheck: [], foreignKeyViolationCount: 0, foreignKeySample: [] };
  if (!(await beginPhase(60, "Checking backup integrity"))) {
    return null;
  }
  try {
    // A backup must be one file: without this, opening it creates -wal and -shm.
    copy.pragma("journal_mode = DELETE");
    copy.pragma("locking_mode = EXCLUSIVE");
    copy.pragma(`cache_size = ${AUDIT_CACHE_SIZE_KIB}`);
    copy.pragma("temp_store = MEMORY");

    audit.quickCheck = (copy.pragma("quick_check") as Array<Record<string, unknown>>)
      .flatMap((row) => Object.values(row).map(String));
  } catch (error) {
    // SQLite throws instead of reporting when the damage stops the check itself.
    audit.quickCheck.push(`check stopped: ${error instanceof Error ? error.message : String(error)}`);
    return audit;
  }

  if (!(await beginPhase(85, "Checking foreign keys"))) {
    return null;
  }
  try {
    for (const row of copy.prepare("SELECT * FROM pragma_foreign_key_check").iterate() as Iterable<Record<string, unknown>>) {
      audit.foreignKeyViolationCount += 1;
      if (audit.foreignKeySample.length < 20) audit.foreignKeySample.push(row);
    }
  } catch (error) {
    audit.quickCheck.push(`check stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  return audit;
}

async function run(): Promise<void> {
  const { sourcePath, targetPath } = workerData as { sourcePath: string; targetPath: string };

  if (!(await beginPhase(10, "Copying database"))) {
    port.postMessage({ kind: "cancelled" } satisfies BackupWorkerMessage);
    return;
  }

  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    // SQLite restarts a backup when another connection writes between two steps.
    // One step for all pages reads a single snapshot, so it always finishes.
    await source.backup(targetPath, { progress: () => 0x7fffffff });
  } finally {
    source.close();
  }

  if (!(await beginPhase(50, "Checkpointing WAL"))) {
    port.postMessage({ kind: "cancelled" } satisfies BackupWorkerMessage);
    return;
  }
  checkpointSourceWal(sourcePath);

  const copy = new Database(targetPath, { fileMustExist: true });
  let audit: DatabaseIntegrityAudit | null;
  try {
    audit = await auditCopy(copy);
  } finally {
    copy.close();
  }

  if (audit === null) {
    port.postMessage({ kind: "cancelled" } satisfies BackupWorkerMessage);
    return;
  }
  port.postMessage({ kind: "done", audit } satisfies BackupWorkerMessage);
}

await run();
