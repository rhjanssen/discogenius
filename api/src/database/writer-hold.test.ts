import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../test-support/active-schema-fixture.js";

process.env.DISCOGENIUS_WAL_MAINTENANCE_INTERVAL_MS = "1000";
process.env.DISCOGENIUS_WAL_HIGH_WATER_BYTES = String(24 * 1024 * 1024);
const { tempDir } = prepareActiveSchemaEnv("writer-hold");
const { db, dbModule } = await openActiveSchemaDb();
const { startWalMaintenance, stopWalMaintenance } = await import("../services/database/wal-maintenance.js");
const {
  resetSqliteWriteMutexStatsForTests, setSqliteWriteHoldBudgetTestModeForTests, sqliteWriteMutexDiagnostics,
} = await import("./sqlite-write-mutex.js");
after(async () => {
  await stopWalMaintenance();
  closeActiveSchemaDb(dbModule, tempDir);
});

db.exec("CREATE TABLE hold_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");

function walState(): { log: number; checkpointed: number } {
  return (db.pragma("wal_checkpoint(NOOP)") as Array<{ log: number; checkpointed: number }>)[0];
}

test("writes run in the order they were asked for", async () => {
  const order: string[] = [];
  const expected: string[] = [];
  for (let round = 0; round < 500; round += 1) {
    const names = ["a", "b", "c", "d"].map((name) => `${round}${name}`);
    expected.push(...names);
    await Promise.all(names.map((name) => dbModule.withSqliteWriteGate(() => { order.push(name); }, "test:order")));
  }
  assert.deepEqual(order, expected);
});

test("asking for a write does not lock the caller out of its own next statement", async () => {
  const later = dbModule.withSqliteWriteGate(() => {}, "test:later");
  db.prepare("INSERT INTO hold_probe (value) VALUES ('direct')").run();
  await later;
  assert.equal(db.prepare("SELECT COUNT(*) FROM hold_probe WHERE value = 'direct'").pluck().get(), 1);
});

test("application commits never checkpoint; the maintenance thread copies the WAL back", async () => {
  db.pragma("wal_checkpoint(TRUNCATE)");
  const insert = db.prepare("INSERT INTO hold_probe (value) VALUES (?)");
  for (let index = 0; index < 1_500; index += 1) insert.run("x".repeat(4_000));
  const written = walState();
  assert.ok(written.log > 1_500, `expected more than 1500 WAL frames, got ${written.log}`);
  assert.equal(written.checkpointed, 0);

  startWalMaintenance();
  const deadline = Date.now() + 15_000;
  while (walState().checkpointed < written.log && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(walState().checkpointed, written.log);
});

test("a long read keeps the WAL large but never costs writers the mutex; the WAL shrinks once it ends", async () => {
  const wal = `${process.env.DB_PATH}-wal`;
  const checkpointGrants = () => sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "wal:checkpoint")?.grants ?? 0;
  const waitFor = async (condition: () => boolean, timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  };
  resetSqliteWriteMutexStatsForTests();
  const reader = new Database(process.env.DB_PATH!);
  try {
    reader.exec("BEGIN; SELECT COUNT(*) FROM hold_probe;");
    const insert = db.prepare("INSERT INTO hold_probe (value) VALUES (?)");
    for (let index = 0; index < 4_000; index += 1) insert.run("y".repeat(4_000));
    startWalMaintenance();
    await waitFor(() => checkpointGrants() > 0, 3_500);
    assert.equal(checkpointGrants(), 0);
    assert.ok(fs.statSync(wal).size > 24 * 1024 * 1024);
    reader.exec("COMMIT");
    await waitFor(() => fs.statSync(wal).size === 0, 15_000);
    assert.equal(fs.statSync(wal).size, 0);
  } finally {
    reader.close();
    await stopWalMaintenance();
  }
});

test("a chunked write with slow rows commits before the hold budget and keeps every row in order", async () => {
  resetSqliteWriteMutexStatsForTests();
  const items = Array.from({ length: 12 }, (_, index) => index);
  const written: number[] = [];
  await dbModule.runGatedChunkedWrite(items, (item) => {
    const until = performance.now() + 40;
    while (performance.now() < until) { /* a row on a cold disk */ }
    db.prepare("INSERT INTO hold_probe (id, value) VALUES (?, 'chunk')").run(10_000 + item);
    written.push(item);
  }, 50, "test:slow-chunk");

  assert.deepEqual(written, items);
  assert.equal(db.prepare("SELECT COUNT(*) FROM hold_probe WHERE value = 'chunk'").pluck().get(), items.length);
  const stats = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "test:slow-chunk");
  assert.ok(stats && stats.grants >= 4, `12 rows of 40ms need several grants, got ${stats?.grants}`);
  assert.ok(stats.maxHoldMs < 250, `held ${stats.maxHoldMs}ms`);
});

test("changes that came in while a checkpoint waited are not copied with the mutex held", async () => {
  const wal = `${process.env.DB_PATH}-wal`;
  const checkpointStats = () => sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "wal:checkpoint");
  const insert = db.prepare("INSERT INTO hold_probe (value) VALUES (?)");
  const write = () => { for (let index = 0; index < 4_000; index += 1) insert.run("z".repeat(4_000)); };
  resetSqliteWriteMutexStatsForTests();
  setSqliteWriteHoldBudgetTestModeForTests(false);
  try {
    await dbModule.withSqliteWriteGateAsyncForTests(async () => {
      write();
      startWalMaintenance();
      const deadline = Date.now() + 15_000;
      while (!sqliteWriteMutexDiagnostics().waitingLabels.includes("wal:checkpoint")) {
        assert.ok(Date.now() < deadline, "the checkpoint never asked for its turn");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      write();
    }, "test:rewrite");
    const deadline = Date.now() + 15_000;
    // A turn is counted when it ends, which is after the file has shrunk.
    while ((fs.statSync(wal).size > 0 || sqliteWriteMutexDiagnostics().held) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.statSync(wal).size, 0);
    assert.ok((checkpointStats()?.grants ?? 0) >= 2, "the first turn must be given up");
  } finally {
    setSqliteWriteHoldBudgetTestModeForTests(null);
    await stopWalMaintenance();
  }
});
