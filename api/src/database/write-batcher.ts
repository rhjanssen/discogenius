import { db, type SyncWriteWork, withSqliteWriteGate } from "../database.js";

type BatchedWrite = {
  label: string;
  write: () => void;
  resolve: () => void;
  reject: (error: unknown) => void;
};

// Writes queued during a long writer wait used to commit as one batch, and the
// hold grew with the wait (production: batch:lyrics:index-sidecar held 108 s).
export const MAX_BATCHED_WRITES = 100;
export const MAX_BATCHED_FLUSH_MS = 50;

const pending: BatchedWrite[] = [];
let flushScheduled = false;

/**
 * Commit small, frequent, low-value writes (artwork selection, provider
 * fallback artwork, lyric sidecar rows) together: one writer-mutex grant and
 * one transaction per batch instead of one grant each. Writes queued while a
 * batch waits for the mutex join the next batch. A batch holds at most
 * MAX_BATCHED_WRITES writes and stops starting new writes once elapsed time
 * reaches MAX_BATCHED_FLUSH_MS so a backlog commits as several bounded grants.
 *
 * Each write runs in its own savepoint. A failing write rejects only its own
 * promise; the rest of the batch commits. The promise resolves after commit.
 * `write` must be synchronous SQL only: no file, network or child-process work.
 */
export function queueBatchedWrite(label: string, write: SyncWriteWork<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    pending.push({ label, write, resolve, reject });
    if (!flushScheduled) {
      flushScheduled = true;
      setImmediate(() => { void flushBatchedWrites(); });
    }
  });
}

function batchLabel(batch: BatchedWrite[]): string {
  const labels = new Set(batch.map((item) => item.label));
  return labels.size === 1 ? `batch:${batch[0].label}` : "batch:mixed";
}

async function flushBatchedWrites(): Promise<void> {
  const batch = pending.splice(0, MAX_BATCHED_WRITES);
  const outcomes: Array<{ ok: true } | { ok: false; error: unknown }> = [];
  let executedCount = 0;
  try {
    await withSqliteWriteGate(() => db.transaction(() => {
      const startedAt = Date.now();
      for (let index = 0; index < batch.length; index += 1) {
        if (index > 0 && Date.now() - startedAt >= MAX_BATCHED_FLUSH_MS) {
          break;
        }
        const item = batch[index];
        executedCount += 1;
        try {
          db.transaction(item.write)();
          outcomes.push({ ok: true });
        } catch (error) {
          outcomes.push({ ok: false, error });
        }
      }
    })(), batchLabel(batch));
    if (executedCount < batch.length) {
      pending.unshift(...batch.slice(executedCount));
    }
    for (let index = 0; index < executedCount; index += 1) {
      const item = batch[index];
      const outcome = outcomes[index];
      if (outcome.ok) item.resolve();
      else item.reject(outcome.error);
    }
  } catch (error) {
    for (const item of batch) item.reject(error);
  } finally {
    if (pending.length > 0) {
      setImmediate(() => { void flushBatchedWrites(); });
    } else {
      flushScheduled = false;
    }
  }
}
