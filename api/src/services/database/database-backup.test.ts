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
