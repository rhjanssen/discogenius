import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("writer-gate-budget");
const { db, dbModule } = await openActiveSchemaDb();
const {
  DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
  isSqliteWriteMutexHeld,
  resetSqliteWriteMutexStatsForTests,
  sqliteWriteMutexDiagnostics,
} = await import("../../database/sqlite-write-mutex.js");
const {
  captureSqliteWriteLockLabels,
  takeSqliteWriteLockLabels,
} = await import("../commands/worker/sqlite-write-lock.js");
const { appEvents, AppEvent } = await import("../commands/app-events.js");
const {
  recordProviderAuthFailure,
  recordProviderAuthOk,
} = await import("../providers/provider-auth-state.js");
const { DownloadProcessor } = await import("./download-processor.js");
const { DownloadWaitQueue } = await import("./download-wait-queue.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

beforeEach(() => {
  db.prepare("DELETE FROM DownloadQueue").run();
  db.prepare("DELETE FROM commands").run();
  db.prepare("DELETE FROM ProviderAuthState").run();
  resetSqliteWriteMutexStatsForTests();
  captureSqliteWriteLockLabels(false);
});

function seedQueuedAlbums(count: number): void {
  const insert = db.prepare(`
    INSERT INTO DownloadQueue (
      ref_key, media_kind, command_name, plan_id, library_id, edition_id, track_ids,
      provider, provider_id, artist_id, album_id,
      title, artist, cover, quality, slot, payload,
      queue_order, priority, trigger
    ) VALUES (?, 'album', 'DownloadAlbum', NULL, 1, NULL, '[]', ?, ?, 'artist-1', ?, ?, 'Budget Artist', NULL, 'LOSSLESS', 'stereo', ?, ?, 0, 1)
  `);
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const provider = i < count - 50 ? "tidal" : "deezer";
      const payload = JSON.stringify({
        provider,
        providerId: `budget-album-${i}`,
        title: `Budget Album ${i}`,
        artist: "Budget Artist",
        slot: "stereo",
      });
      insert.run(
        `album:${provider}:budget-${i}`,
        provider,
        `budget-album-${i}`,
        `album-${i}`,
        `Budget Album ${i}`,
        payload,
        i + 1,
      );
    }
  })();
}

test("provider-auth-state persists auth row in one gate and stamps/clears 2,500 queued rows in bounded chunks", async () => {
  seedQueuedAlbums(2500);
  captureSqliteWriteLockLabels(true);

  await recordProviderAuthFailure("tidal", "Tidal login expired (token has expired).");
  const failLabels = takeSqliteWriteLockLabels();
  assert.equal(failLabels[0], "provider-auth:needs-reauth");
  const stampChunks = failLabels.filter((label) => label === "provider-auth:stamp-held");
  assert.ok(stampChunks.length >= 20, `expected chunked stamping across 2,450 rows, got ${stampChunks.length} chunks`);

  await recordProviderAuthOk("tidal", { force: true });
  const okLabels = takeSqliteWriteLockLabels();
  assert.equal(okLabels[0], "provider-auth:ok");
  const clearChunks = okLabels.filter((label) => label === "provider-auth:clear-held");
  assert.ok(clearChunks.length >= 20, `expected chunked clearing across 2,450 rows, got ${clearChunks.length} chunks`);

  const diag = sqliteWriteMutexDiagnostics();
  assert.ok(
    diag.longestHoldMs <= DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
    `expected all auth holds <= ${DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS}ms, got ${diag.longestHoldMs}ms (${diag.longestHoldLabel})`,
  );
  captureSqliteWriteLockLabels(false);
});

test("download:progress releases the writer mutex before emitting COMMAND_UPDATED", () => {
  const commandId = Number(db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, worker_id, started_at, priority, trigger)
    VALUES ('DownloadAlbum', 'progress-test-1', ?, 'started', 'worker-1', CURRENT_TIMESTAMP, 0, 1)
  `).run(JSON.stringify({
    provider: "tidal",
    providerId: "progress-test-1",
    title: "Progress Album",
    artist: "Progress Artist",
    slot: "stereo",
  })).lastInsertRowid);

  let eventFired = false;
  let mutexHeldDuringEvent: boolean | null = null;
  const listener = (event: { id: number }) => {
    if (event.id !== commandId) return;
    eventFired = true;
    mutexHeldDuringEvent = isSqliteWriteMutexHeld();
  };
  appEvents.on(AppEvent.COMMAND_UPDATED, listener);

  try {
    const processor = new DownloadProcessor();
    const ok = (processor as any).tryWriteDownloadState(
      commandId,
      { progress: 42, state: "downloading", statusMessage: "Downloading track 3/7" },
      "worker-1",
    );
    assert.equal(ok, true);
    assert.equal(eventFired, true, "expected COMMAND_UPDATED event to fire");
    assert.equal(mutexHeldDuringEvent, false, "download:progress must not hold SQLite write mutex while listeners run");
  } finally {
    appEvents.off(AppEvent.COMMAND_UPDATED, listener);
  }
});

test("processQueue admits from 2,500 queued albums outside one long write gate and stays under 250ms per hold", async () => {
  seedQueuedAlbums(2500);
  const processor = new DownloadProcessor();
  (processor as any).suspended = false;
  (processor as any).isPaused = false;
  (processor as any).probeDeezerQueueAuth = async () => {};

  let dispatchCount = 0;
  let mutexHeldDuringDispatch: boolean | null = null;
  (processor as any).dispatchDownloadPhase = async (job: { id: number; payload: { provider?: string } }) => {
    dispatchCount += 1;
    mutexHeldDuringDispatch = isSqliteWriteMutexHeld();
    // Register active download slot so the while loop sees this provider as busy.
    (processor as any).activeDownloads.set(job.id, {
      provider: String(job.payload?.provider || "tidal"),
      type: "album",
      providerId: `job-${job.id}`,
      workerId: "test-worker",
      abortController: new AbortController(),
      cancelRequested: false,
    });
  };

  captureSqliteWriteLockLabels(true);
  await processor.processQueue(true);
  const labels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.ok(dispatchCount >= 1, "expected at least one album to be admitted and dispatched");
  assert.equal(mutexHeldDuringDispatch, false, "dispatchDownloadPhase must run outside the write gate");
  assert.equal(
    labels.includes("download:schedule"),
    false,
    `processQueue must not wrap whole admission in download:schedule; saw labels: ${labels.join(", ")}`,
  );
  assert.ok(labels.includes("download:claim"), `expected short download:claim grant; saw: ${labels.join(", ")}`);

  const diag = sqliteWriteMutexDiagnostics();
  assert.ok(
    diag.longestHoldMs <= DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
    `expected max hold <= ${DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS}ms on 2,500 queued albums, got ${diag.longestHoldMs}ms (${diag.longestHoldLabel})`,
  );
});

test("pause that lands during the admission claim does not dispatch and releases the claim", async () => {
  seedQueuedAlbums(3);
  const processor = new DownloadProcessor();
  (processor as any).suspended = false;
  (processor as any).isPaused = false;
  (processor as any).probeDeezerQueueAuth = async () => {};

  let dispatchCount = 0;
  (processor as any).dispatchDownloadPhase = async () => { dispatchCount += 1; };

  const original = DownloadWaitQueue.commitPlannedClaim.bind(DownloadWaitQueue);
  let pausedDuringClaim = false;
  (DownloadWaitQueue as any).commitPlannedClaim = (winner: unknown) => {
    const result = original(winner as never);
    // Operator pauses while admission is inside the download:claim gate.
    (processor as any).isPaused = true;
    pausedDuringClaim = true;
    return result;
  };
  try {
    await processor.processQueue(true);
  } finally {
    (DownloadWaitQueue as any).commitPlannedClaim = original;
  }

  assert.equal(pausedDuringClaim, true, "expected admission to reach the claim");
  assert.equal(dispatchCount, 0, "no provider download may start after a pause");
  const started = Number((db.prepare("SELECT count(*) AS n FROM commands WHERE name LIKE 'Download%'").get() as { n: number }).n);
  assert.equal(started, 0, "claimed-but-unstarted commands are released back to the wait queue");
  const waiting = Number((db.prepare("SELECT count(*) AS n FROM DownloadQueue WHERE command_id IS NULL").get() as { n: number }).n);
  assert.equal(waiting, 3, "all wait rows stay queued");
});
