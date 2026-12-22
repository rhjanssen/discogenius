/**
 * Main-thread supervisor for the WAL maintenance thread.
 *
 * Owns the worker's lifecycle, relays its write-gate requests to the
 * process-global lock (which lives on this thread), and keeps the last few
 * checkpoint attempts so `/health` can answer whether forcing a checkpoint
 * window actually reclaims the file under load. See `wal-maintenance-worker.ts`
 * for why the checkpoint cannot run here.
 */
import { Worker } from "node:worker_threads";

import { readIntEnv } from "../../utils/env.js";
import { resolveWorkerEntry } from "../../utils/worker-entry.js";
import { DB_PATH } from "../config/bootstrap.js";
import { sqliteWriteMutexWorkerData, forceReleaseSqliteWriteMutexOwner, SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY } from "../../database/sqlite-write-mutex.js";
import type { WalMaintenanceAttempt, WalWorkerToMain } from "./wal-maintenance-worker.js";

/** Keep the tail, not the history: enough to see a trend, bounded in memory. */
const ATTEMPT_HISTORY = 10;

const recentAttempts: WalMaintenanceAttempt[] = [];
let worker: Worker | null = null;
let stopping = false;
let restartTimer: ReturnType<typeof setTimeout> | null = null;

function resolveSpawn(): { entry: string; workerData: Record<string, unknown> } {
  return resolveWorkerEntry(import.meta.url, "wal-maintenance-worker", {
    walMaintenance: {
      dbPath: DB_PATH,
      intervalMs: readIntEnv("DISCOGENIUS_WAL_MAINTENANCE_INTERVAL_MS", 10_000, 1_000),
      // Bound disk growth during sustained writes without checkpointing each commit.
      highWaterBytes: readIntEnv("DISCOGENIUS_WAL_HIGH_WATER_BYTES", 256 * 1024 * 1024, 1024 * 1024),
      checkpointTimeoutMs: readIntEnv("DISCOGENIUS_WAL_CHECKPOINT_TIMEOUT_MS", 200, 10),
    },
    ...sqliteWriteMutexWorkerData(),
  });
}

export function startWalMaintenance(): void {
  if (worker) return;
  if (process.env.DISCOGENIUS_WAL_MAINTENANCE === "0") {
    console.log("🗒️  WAL maintenance thread disabled by configuration");
    return;
  }

  const { entry, workerData } = resolveSpawn();
  stopping = false;
  const ownerToken = Number(workerData[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]);
  const spawned = new Worker(entry, { workerData });
  worker = spawned;

  spawned.on("message", (message: WalWorkerToMain) => {
    switch (message?.kind) {
      case "walAttempt":
        recentAttempts.push(message.attempt);
        if (recentAttempts.length > ATTEMPT_HISTORY) recentAttempts.shift();
        {
          const { walBytesBefore, walBytesAfter, busy, tookMs, waitedForGateMs } = message.attempt;
          const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)}MB`;
          console.warn(
            `[WalMaintenance] forced checkpoint ${mb(walBytesBefore)} -> ${mb(walBytesAfter)}`
            + ` busy=${busy} took=${tookMs}ms gateWait=${waitedForGateMs}ms`,
          );
        }
        break;
      case "walBlocked":
        console.warn(`[WalMaintenance] ${(message.walBytes / 1048576).toFixed(1)}MB WAL cannot shrink: a read that started earlier is still open`);
        break;
      default:
        break;
    }
  });

  const handleExit = (reason: string) => {
    // Never leave the gate held by a thread that no longer exists — one crash
    // here would otherwise stop every writer in the process.
    forceReleaseSqliteWriteMutexOwner(ownerToken);
    if (worker === spawned) worker = null;
    console.warn(`[WalMaintenance] thread stopped (${reason})`);
    if (!stopping) {
      restartTimer = setTimeout(() => { restartTimer = null; startWalMaintenance(); }, 10_000);
      restartTimer.unref();
    }
  };
  spawned.on("error", (error) => console.warn("[WalMaintenance] worker error:", error));
  spawned.on("exit", (code) => handleExit(`exit code ${code}`));
  spawned.unref();
}

export async function stopWalMaintenance(): Promise<void> {
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  const spawned = worker;
  if (!spawned) return;
  worker = null;
  try {
    spawned.postMessage({ kind: "shutdown" });
    await spawned.terminate();
  } catch {
    // best-effort shutdown
  }
}

export function walMaintenanceDiagnostics(): {
  running: boolean;
  attempts: number;
  lastAttempt: WalMaintenanceAttempt | null;
  /** Bytes reclaimed across the retained window — 0 means forcing isn't working. */
  reclaimedBytes: number;
} {
  const reclaimedBytes = recentAttempts.reduce(
    (total, attempt) => total + Math.max(0, attempt.walBytesBefore - attempt.walBytesAfter),
    0,
  );
  return {
    running: worker != null,
    attempts: recentAttempts.length,
    lastAttempt: recentAttempts.length > 0 ? recentAttempts[recentAttempts.length - 1] : null,
    reclaimedBytes,
  };
}
