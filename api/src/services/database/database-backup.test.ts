import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";

import { prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("database-backup");
const dbModule = await import("../../database.js");
const { updateConfig } = await import("../config/config.js");
const { BACKUPS_DIR, listBackupsAsync } = await import("./backup-files.js");
const {
  resetSqliteWriteMutexStatsForTests,
  sqliteWriteMutexDiagnostics,
} = await import("../../database/sqlite-write-mutex.js");
const {
  RETAINED_BACKUPS,
  RETAINED_BACKUP_DAYS,
  backupDatabase,
  selectExpiredBackups,
} = await import("./database-backup.js");
const { cancelRestore, requestRestore } = await import("./database-restore.js");

dbModule.initDatabase();

afterEach(() => {
  cancelRestore();
  updateConfig("backup", { retention_count: RETAINED_BACKUPS, retention_days: RETAINED_BACKUP_DAYS });
  fs.rmSync(BACKUPS_DIR, { recursive: true, force: true });
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("selectExpiredBackups enforces count and age while keeping newest and restore target", () => {
  const nowMs = Date.parse("2026-12-26T12:00:00.000Z");
  const daysAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();
  const backups = [
    { name: "discogenius_backup_5.db", size: 100, time: daysAgo(45) },
    { name: "discogenius_backup_4.db", size: 100, time: daysAgo(10) },
    { name: "discogenius_backup_3.db", size: 100, time: daysAgo(35) },
    { name: "discogenius_backup_2.db", size: 100, time: daysAgo(40) },
    { name: "discogenius_backup_1.db", size: 100, time: daysAgo(50) },
  ];

  // Index 0 is never expired even if older than maxAgeDays.
  // Index 1 is within count (3) and age (30).
  // Index 2 is within count (3) but older than 30 days.
  // Index 3 is protected by restore request.
  // Index 4 exceeds count and age.
  const expired = selectExpiredBackups(backups, {
    maxCount: 3,
    maxAgeDays: 30,
    protectedName: "discogenius_backup_2.db",
    nowMs,
  });
  assert.deepEqual(
    expired.map((item) => item.name),
    ["discogenius_backup_3.db", "discogenius_backup_1.db"],
  );

  // maxAgeDays = 0 disables age-based pruning.
  const countOnly = selectExpiredBackups(backups, { maxCount: 2, maxAgeDays: 0, nowMs });
  assert.deepEqual(
    countOnly.map((item) => item.name),
    ["discogenius_backup_3.db", "discogenius_backup_2.db", "discogenius_backup_1.db"],
  );
});

test("backupDatabase defaults to 3 backups and cleans stale partial files", async () => {
  assert.equal(RETAINED_BACKUPS, 3);
  assert.equal(RETAINED_BACKUP_DAYS, 30);

  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const partials = [
    "discogenius_backup_old.db.partial",
    "discogenius_backup_old.db.partial-journal",
    "discogenius_backup_old.db.partial-wal",
    "discogenius_backup_old.db.partial-shm",
  ];
  for (const name of partials) fs.writeFileSync(path.join(BACKUPS_DIR, name), "stale");

  const seed = await backupDatabase();
  assert.equal(
    fs.readdirSync(BACKUPS_DIR).filter((name) => name.includes(".db.partial")).length,
    0,
    "stale partial files and sidecars must be removed",
  );

  // Create 3 older completed backups + 1 aged backup.
  const names = [
    "discogenius_backup_2026-12-01.db",
    "discogenius_backup_2026-12-02.db",
    "discogenius_backup_2026-12-03.db",
  ];
  for (const name of names) {
    fs.copyFileSync(seed.backupPath, path.join(BACKUPS_DIR, name));
  }

  // Trigger backup with configured retention_count = 2 and retention_days = 0.
  updateConfig("backup", { retention_count: 2, retention_days: 0 });
  const newest = await backupDatabase();
  const remaining = await listBackupsAsync();
  assert.equal(remaining.length, 2);
  assert.equal(remaining[0]?.name, path.basename(newest.backupPath));

  // Now age-prune down to just the newest backup (protecting one queued for restore).
  const oldTime = new Date(Date.now() - 40 * 86_400_000);
  const protectedPath = path.join(BACKUPS_DIR, "discogenius_backup_2020-01-01.db");
  const expiredPath = path.join(BACKUPS_DIR, "discogenius_backup_2020-01-02.db");
  fs.copyFileSync(newest.backupPath, protectedPath);
  fs.copyFileSync(newest.backupPath, expiredPath);
  fs.utimesSync(protectedPath, oldTime, oldTime);
  fs.utimesSync(expiredPath, oldTime, oldTime);
  requestRestore(protectedPath);

  updateConfig("backup", { retention_count: 10, retention_days: 30 });
  await backupDatabase();
  assert.equal(fs.existsSync(protectedPath), true, "restore-queued backup must survive age pruning");
  assert.equal(fs.existsSync(expiredPath), false, "expired backup must be pruned by max age");
});

test("backupDatabase emits ordered phase progress and cleans partial files on cancellation", async () => {
  const updates: Array<{ progress: number; phase: string }> = [];
  const completed = await backupDatabase({
    onProgress: (update) => {
      updates.push({ ...update });
    },
  });

  assert.equal(completed.integrity.status, "healthy");
  assert.deepEqual(
    updates.map((u) => u.phase),
    [
      "Copying database",
      "Checkpointing WAL",
      "Checking backup integrity",
      "Checking foreign keys",
    ],
  );
  for (let i = 1; i < updates.length; i += 1) {
    assert.ok(
      updates[i]!.progress > updates[i - 1]!.progress,
      `progress must increase monotonically (${updates[i - 1]!.progress} -> ${updates[i]!.progress})`,
    );
  }

  // Cancel cleanly between phases after the copy phase has written .partial files.
  const backupsBeforeCancel = await listBackupsAsync();
  const seenBeforeCancel: string[] = [];
  let cancelled = false;
  await assert.rejects(
    backupDatabase({
      onProgress: (update) => {
        seenBeforeCancel.push(update.phase);
        if (update.phase === "Checkpointing WAL") {
          cancelled = true;
        }
      },
      isCancelled: () => cancelled,
    }),
    /cancel/i,
  );

  assert.deepEqual(seenBeforeCancel, ["Copying database", "Checkpointing WAL"]);
  assert.equal(
    fs.readdirSync(BACKUPS_DIR).filter((name) => name.includes(".db.partial")).length,
    0,
    "cancelled backup must remove .partial files and sidecars",
  );
  assert.equal(
    (await listBackupsAsync()).length,
    backupsBeforeCancel.length,
    "cancelled backup must not finalize a new backup file",
  );

  // Cancel before starting spawns no partial files and no new backup.
  await assert.rejects(
    backupDatabase({ isCancelled: () => true }),
    /cancel/i,
  );
  assert.equal(
    fs.readdirSync(BACKUPS_DIR).filter((name) => name.includes(".db.partial")).length,
    0,
  );
  assert.equal((await listBackupsAsync()).length, backupsBeforeCancel.length);
});

test("backupDatabase checkpoints WAL off-thread after copy snapshot closes without blocking writers", async () => {
  const { db, withSqliteWriteGateAsyncForTests } = dbModule;
  db.exec("CREATE TABLE IF NOT EXISTS backup_wal_probe (id INTEGER PRIMARY KEY, payload BLOB)");
  try {
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
      INSERT INTO backup_wal_probe (payload) SELECT randomblob(4000) FROM n
    `);

    const [before] = db.pragma("wal_checkpoint(NOOP)") as Array<{ busy: number; log: number; checkpointed: number }>;
    assert.ok(before.log > before.checkpointed, `expected uncheckpointed WAL frames before backup, got ${JSON.stringify(before)}`);

    let releaseWriteGate: (() => void) | null = null;
    let gateHoldPromise: Promise<void> | null = null;
    const walSnapshotsAfterCheckpoint: Array<{ busy: number; log: number; checkpointed: number }> = [];
    let writerRanDuringCopy = false;

    await backupDatabase({
      onProgress: ({ phase }) => {
        if (phase === "Copying database") {
          // Prove live writers are not blocked while the read-only copy runs.
          db.prepare("INSERT INTO backup_wal_probe (payload) VALUES (randomblob(4000))").run();
          writerRanDuringCopy = true;
        }
        if (phase === "Checkpointing WAL") {
          // Hold the main-process write gate across the WAL checkpoint phase.
          // If the worker waited on the write gate, this would deadlock.
          gateHoldPromise = withSqliteWriteGateAsyncForTests(
            () => new Promise<void>((resolve) => {
              releaseWriteGate = resolve;
            }),
            "test:backup-wal-concurrent-writer",
          );
        }
        if (phase === "Checking backup integrity") {
          releaseWriteGate?.();
          releaseWriteGate = null;
          const [snapshot] = db.pragma("wal_checkpoint(NOOP)") as Array<{ busy: number; log: number; checkpointed: number }>;
          walSnapshotsAfterCheckpoint.push(snapshot);
        }
      },
    });
    if (releaseWriteGate) (releaseWriteGate as () => void)();
    if (gateHoldPromise) await gateHoldPromise;

    assert.equal(writerRanDuringCopy, true);
    const walAfterCheckpointPhase = walSnapshotsAfterCheckpoint[0];
    assert.ok(walAfterCheckpointPhase, "Checking backup integrity phase must run after Checkpointing WAL");
    assert.ok(
      walAfterCheckpointPhase.checkpointed >= before.log,
      `expected passive WAL checkpoint to drain accumulated frames (before=${JSON.stringify(before)}, after=${JSON.stringify(walAfterCheckpointPhase)})`,
    );
  } finally {
    db.exec("DROP TABLE IF EXISTS backup_wal_probe");
  }
});

test("backupDatabase records integrity under labeled backup:record-integrity write gate", async () => {
  resetSqliteWriteMutexStatsForTests();
  const { integrity } = await backupDatabase();
  assert.equal(integrity.status, "healthy");

  const stats = sqliteWriteMutexDiagnostics().byLabel.find(
    (entry) => entry.label === "backup:record-integrity",
  );
  assert.ok(stats, "expected backup:record-integrity label in SQLite write mutex diagnostics");
  assert.ok(stats.grants >= 1, `expected at least 1 grant for backup:record-integrity, got ${stats.grants}`);
});
