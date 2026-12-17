import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("write-batcher");
const { db, dbModule } = await openActiveSchemaDb();
const { MAX_BATCHED_FLUSH_MS, MAX_BATCHED_WRITES, queueBatchedWrite } = await import("./write-batcher.js");
const { resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("./sqlite-write-mutex.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

db.exec("CREATE TABLE batch_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");

test("writes queued together commit under one writer grant and a failing write rejects only itself", async () => {
  resetSqliteWriteMutexStatsForTests();
  const insert = (id: number, value: string | null) => () => {
    db.prepare("INSERT INTO batch_probe (id, value) VALUES (?, ?)").run(id, value);
  };
  const results = await Promise.allSettled([
    queueBatchedWrite("test:a", insert(1, "one")),
    queueBatchedWrite("test:b", insert(2, null)),
    queueBatchedWrite("test:a", insert(3, "three")),
  ]);

  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.deepEqual(
    db.prepare("SELECT id, value FROM batch_probe ORDER BY id").all(),
    [{ id: 1, value: "one" }, { id: 3, value: "three" }],
  );
  const grants = sqliteWriteMutexDiagnostics().byLabel.filter((entry) => entry.label.startsWith("batch:"));
  assert.deepEqual(grants.map((entry) => [entry.label, entry.grants]), [["batch:mixed", 1]]);
});

test("a write queued while a batch commits lands in the next batch", async () => {
  resetSqliteWriteMutexStatsForTests();
  let second: Promise<void> | null = null;
  await queueBatchedWrite("test:first", () => {
    db.prepare("INSERT INTO batch_probe (id, value) VALUES (10, 'first')").run();
    second = queueBatchedWrite("test:second", () => {
      db.prepare("INSERT INTO batch_probe (id, value) VALUES (11, 'second')").run();
    });
  });
  await second;
  assert.deepEqual(db.prepare("SELECT value FROM batch_probe WHERE id >= 10 ORDER BY id").pluck().all(), ["first", "second"]);
  const labels = sqliteWriteMutexDiagnostics().byLabel.map((entry) => entry.label).filter((label) => label.startsWith("batch:")).sort();
  assert.deepEqual(labels, ["batch:test:first", "batch:test:second"]);
});

test("a backlog larger than one batch commits as several bounded grants", async () => {
  resetSqliteWriteMutexStatsForTests();
  const total = MAX_BATCHED_WRITES * 2 + 1;
  await Promise.all(Array.from({ length: total }, (_, index) => queueBatchedWrite("test:backlog", () => {
    db.prepare("INSERT INTO batch_probe (id, value) VALUES (?, 'backlog')").run(1000 + index);
  })));
  assert.equal(db.prepare("SELECT COUNT(*) FROM batch_probe WHERE value = 'backlog'").pluck().get(), total);
  const grants = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "batch:test:backlog");
  assert.equal(grants?.grants, 3);
});

test("a slow batch stops at the ms cap and defers remaining items to subsequent bounded flushes", async () => {
  resetSqliteWriteMutexStatsForTests();
  const actualNow = Date.now;
  let now = 2_000_000_000_000;
  Date.now = () => now;
  const order: number[] = [];
  try {
    const stepMs = Math.ceil(MAX_BATCHED_FLUSH_MS / 2);
    await Promise.all(
      Array.from({ length: 6 }, (_, index) => queueBatchedWrite("test:slow-cap", () => {
        order.push(index);
        now += stepMs;
      })),
    );
  } finally {
    Date.now = actualNow;
  }
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
  const stats = sqliteWriteMutexDiagnostics().byLabel.find((entry) => entry.label === "batch:test:slow-cap");
  assert.ok(stats);
  assert.equal(stats.grants, 3, `expected 3 bounded flushes of 2 items each, got ${stats.grants}`);
  assert.ok(stats.maxHoldMs <= MAX_BATCHED_FLUSH_MS + 10, `expected max hold near ${MAX_BATCHED_FLUSH_MS}ms, got ${stats.maxHoldMs}ms`);
});
