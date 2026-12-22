/**
 * The only checkpointer while the app runs: application connections have
 * autocheckpoint off, so page copies and fsyncs never happen inside the writer
 * mutex. PASSIVE runs beside writers. Only a WAL past the high-water mark takes
 * the mutex, for a TRUNCATE that finds its frames already copied. Report the
 * outcome so operators can verify it.
 */
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import {
  withSqliteWriteMutexAsync,
} from "../../database/sqlite-write-mutex.js";

export interface WalMaintenanceAttempt {
  at: string;
  /** WAL size before the attempt, bytes. */
  walBytesBefore: number;
  walBytesAfter: number;
  /** `busy` from the checkpoint pragma: 1 means it gave up waiting. */
  busy: number;
  /** Frames in the WAL, and how many were copied back. */
  log: number;
  checkpointed: number;
  /** Wall time of the checkpoint itself, excluding the gate wait. */
  tookMs: number;
  waitedForGateMs: number;
  error?: string;
}

export type WalWorkerToMain =
  | { kind: "walAttempt"; attempt: WalMaintenanceAttempt }
  | { kind: "walBlocked"; walBytes: number };

export type MainToWalWorker =
  | { kind: "shutdown" };

interface WalMaintenanceConfig {
  dbPath: string;
  /** How often to look at the WAL. */
  intervalMs: number;
  /** Force a checkpoint window once the WAL exceeds this many bytes. */
  highWaterBytes: number;
  /** How long TRUNCATE may wait, with the writer mutex held, for running reads. */
  checkpointTimeoutMs: number;
}

const config = (workerData as { walMaintenance?: WalMaintenanceConfig } | null)?.walMaintenance;
if (!config || !parentPort) {
  throw new Error("wal-maintenance-worker spawned without configuration");
}
const port = parentPort;

const db = new Database(config.dbPath, { fileMustExist: true });
db.pragma("journal_mode = WAL");

let shuttingDown = false;

port.on("message", (message: MainToWalWorker) => {
  if (message?.kind === "shutdown") {
    shuttingDown = true;
  }
});

/**
 * Take the process writer mutex so checkpoint does not overlap command writes.
 * Waiting is async, so this thread stays responsive.
 */
async function withWriteGate<T>(_label: string, work: () => T): Promise<{ value: T; waitedMs: number }> {
  const queuedAt = Date.now();
  return withSqliteWriteMutexAsync(() => {
    const waitedMs = Date.now() - queuedAt;
    return { value: work(), waitedMs };
  }, _label);
}

function walBytes(): number {
  try {
    return fs.statSync(`${config!.dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A fully copied WAL makes the next commit restart the log, which fsyncs its
 * header inside the writer mutex. Small leftovers therefore wait for a minute
 * instead of buying that fsync every tick.
 */
const EAGER_CHECKPOINT_FRAMES = 1_000;
const MAX_CHECKPOINT_DELAY_MS = 60_000;
let lastPassiveAt = 0;

function pendingFrames(): number {
  const [state] = db.pragma("wal_checkpoint(NOOP)") as Array<{ log: number; checkpointed: number }>;
  return state.log - state.checkpointed;
}

function copyFramesBesideWriters(): void {
  const pending = pendingFrames();
  if (pending <= 0) return;
  if (pending < EAGER_CHECKPOINT_FRAMES && Date.now() - lastPassiveAt < MAX_CHECKPOINT_DELAY_MS) return;
  db.pragma("wal_checkpoint(PASSIVE)");
  lastPassiveAt = Date.now();
}

let blockedByReader = false;

async function tick(): Promise<void> {
  copyFramesBesideWriters();
  const before = walBytes();
  if (before < config!.highWaterBytes) {
    blockedByReader = false;
    return;
  }

  // PASSIVE stops at the oldest open read snapshot. While one is older than
  // most of the WAL a TRUNCATE cannot succeed either, and it would only keep
  // every writer waiting. Report it once and look again next tick.
  if (pendingFrames() >= EAGER_CHECKPOINT_FRAMES) db.pragma("wal_checkpoint(PASSIVE)");
  if (pendingFrames() >= EAGER_CHECKPOINT_FRAMES) {
    if (!blockedByReader) port.postMessage({ kind: "walBlocked", walBytes: before } satisfies WalWorkerToMain);
    blockedByReader = true;
    return;
  }

  let outcome: WalMaintenanceAttempt;
  try {
    const { value, waitedMs } = await withWriteGate("wal:checkpoint", () => {
      const previousTimeout = db.pragma("busy_timeout", { simple: true });
      const startedAt = Date.now();
      try {
        // With every frame copied and no writer active, new readers no longer
        // use the WAL. Only statements that already run have to finish.
        db.pragma(`busy_timeout = ${config!.checkpointTimeoutMs}`);
        const [row] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number; log: number; checkpointed: number }>;
        return { ...row, tookMs: Date.now() - startedAt };
      } finally {
        db.pragma(`busy_timeout = ${previousTimeout}`);
      }
    });
    outcome = {
      at: new Date().toISOString(),
      walBytesBefore: before,
      walBytesAfter: walBytes(),
      waitedForGateMs: waitedMs,
      ...value,
    };
  } catch (error: any) {
    outcome = {
      at: new Date().toISOString(),
      walBytesBefore: before,
      walBytesAfter: walBytes(),
      waitedForGateMs: 0,
      busy: 1,
      log: 0,
      checkpointed: 0,
      tookMs: 0,
      error: String(error?.message || error),
    };
  }
  if (outcome.busy === 0) blockedByReader = false;

  port.postMessage({ kind: "walAttempt", attempt: outcome } satisfies WalWorkerToMain);
}

async function loop(): Promise<void> {
  while (!shuttingDown) {
    try {
      await tick();
    } catch (error) {
      console.warn("[WalMaintenance] checkpoint tick failed:", error);
    }
    await sleep(config!.intervalMs);
  }
  try {
    db.close();
  } catch {
    // Shutting down anyway.
  }
}

void loop();
