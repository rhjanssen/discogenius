/**
 * Process-wide SQLite writer admission for Node worker_threads.
 * Four threads with busy_timeout=0 must never see SQLITE_BUSY
 * when they take the mutex around each write.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import {
  DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
  DEFAULT_WRITE_GATE_SHIELD_CAP_MS,
  SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY,
  SQLITE_WRITE_MUTEX_WORKER_DATA_KEY,
  SqliteWriteHoldBudgetError,
  clearSqliteWriteHoldBudgetOverride,
  forceReleaseSqliteWriteMutexOwner,
  getOrCreateSqliteWriteMutexSab,
  isSqliteWriteGateContended,
  isSqliteWriteMutexHeld,
  registerSqliteWriteHoldBudget,
  resetSqliteWriteGateContentionForTests,
  resetSqliteWriteHoldBudgetWarningsForTests,
  resetSqliteWriteMutexStatsForTests,
  setSqliteWriteHoldBudgetTestModeForTests,
  sqliteWriteMutexDiagnostics,
  sqliteWriteMutexWorkerData,
  sqliteWritePressure,
  withSqliteWriteMutexAsync,
  withSqliteWriteMutexSync,
} from "./sqlite-write-mutex.js";

test("writer hold diagnostics preserve milliseconds across a second boundary", () => {
  const actualNow = Date.now;
  let now = 1_800_000_000_980;
  Date.now = () => now;
  try {
    withSqliteWriteMutexSync(() => {
      now += 37;
      assert.equal(sqliteWriteMutexDiagnostics().heldForMs, 37);
    }, "test:precise-hold");
  } finally {
    Date.now = actualNow;
  }
});

function holdWorker(name: string, onAcquired?: () => void) {
  const data = sqliteWriteMutexWorkerData();
  const worker = new Worker(new URL("../services/commands/worker/command-worker-bootstrap.mjs", import.meta.url), {
    workerData: { ...data, mode: "hold", name, __entry: new URL("./sqlite-write-mutex.fixture.ts", import.meta.url).href },
  });
  const queued = new Promise<void>((resolve, reject) => {
    worker.on("message", (message) => { if (message.kind === "queued") resolve(); });
    worker.once("error", reject);
  });
  const acquired = new Promise<void>((resolve, reject) => {
    worker.on("message", (message) => { if (message.kind === "acquired") { onAcquired?.(); resolve(); } });
    worker.once("error", reject);
  });
  return { worker, queued, acquired, token: Number(data[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]) };
}

test("production writers receive the lock in arrival order across worker threads", { timeout: 10_000 }, async () => {
  const names = ["first writer", "second writer", "third writer"];
  const order: string[] = [];
  const holders: ReturnType<typeof holdWorker>[] = [];
  registerSqliteWriteHoldBudget("test:hold-until-writers-queue", {
    maxHoldMs: 5_000,
    reason: "test holds mutex while spawning three worker threads",
  });
  try {
    await withSqliteWriteMutexAsync(async () => {
      for (const name of names) {
        const holder = holdWorker(name, () => { order.push(name); holder.worker.postMessage("release"); });
        holders.push(holder);
        await holder.queued;
      }
      assert.deepEqual(sqliteWriteMutexDiagnostics().waitingLabels, names);
    }, "test:hold-until-writers-queue");
    await Promise.all(holders.map(holder => holder.acquired));
    assert.deepEqual(order, names);
  } finally {
    clearSqliteWriteHoldBudgetOverride("test:hold-until-writers-queue");
    for (const holder of holders) {
      await holder.worker.terminate();
      forceReleaseSqliteWriteMutexOwner(holder.token);
    }
  }
});

test("terminating a queued production writer removes its ticket without releasing another owner", { timeout: 10_000 }, async () => {
  await withSqliteWriteMutexAsync(async () => {
    const holder = holdWorker("interrupted waiter");
    await holder.queued;
    await holder.worker.terminate();
    assert.equal(forceReleaseSqliteWriteMutexOwner(holder.token), true);
    assert.equal(sqliteWriteMutexDiagnostics().queueDepth, 0);
    assert.equal(isSqliteWriteMutexHeld(), true);
  });
  assert.equal(isSqliteWriteMutexHeld(), false);
});

test("a contended synchronous HTTP write fails promptly and a dead owner releases its ticket", { timeout: 10_000 }, async () => {
  const holder = holdWorker("long writer");
  try {
    await holder.acquired;
    const started = performance.now();
    assert.throws(() => withSqliteWriteMutexSync(() => undefined), { code: "SQLITE_BUSY" });
    assert.ok(performance.now() - started < 1_000, "HTTP thread must not wait out the 15-second worker timeout");
  } finally {
    await holder.worker.terminate();
    forceReleaseSqliteWriteMutexOwner(holder.token);
  }
  assert.equal(isSqliteWriteMutexHeld(), false);
  await withSqliteWriteMutexAsync(() => undefined);
});

test("async writers on the same thread take turns across an await", async () => {
  const order: string[] = [];
  const first = withSqliteWriteMutexAsync(async () => {
    order.push("a-start");
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push("a-end");
    return "a";
  });
  const second = withSqliteWriteMutexAsync(async () => {
    order.push("b-start");
    order.push("b-end");
    return "b";
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const whileContended = sqliteWriteMutexDiagnostics();
  assert.equal(whileContended.held, true);
  assert.equal(whileContended.queueDepth, 1);
  assert.equal(whileContended.ownerToken !== null, true);
  const results = await Promise.all([first, second]);
  assert.deepEqual(results, ["a", "b"]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
  const after = sqliteWriteMutexDiagnostics();
  assert.equal(after.held, false);
  assert.equal(after.queueDepth, 0);
  assert.equal(after.maxQueueDepth >= 2, true);
});

test("nested sync writes re-enter while an async holder is active", async () => {
  await withSqliteWriteMutexAsync(() => {
    withSqliteWriteMutexSync(() => undefined);
    withSqliteWriteMutexSync(() => undefined);
  });
});

test("an unrelated callback cannot borrow an async writer's ownership on the same thread", async () => {
  let release!: () => void;
  let ready!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { ready = resolve; });
  const writer = withSqliteWriteMutexAsync(async () => {
    ready();
    await pending;
    withSqliteWriteMutexSync(() => undefined);
    await withSqliteWriteMutexAsync(() => undefined);
  });
  try {
    await started;
    assert.throws(() => withSqliteWriteMutexSync(() => assert.fail("unrelated write entered")), { code: "SQLITE_BUSY" });
  } finally { release(); await writer; }
  withSqliteWriteMutexSync(() => undefined);
});

test("a terminated worker's owner token can release its abandoned mutex", async () => {
  const workerMutexData = sqliteWriteMutexWorkerData();
  const mutex = workerMutexData[SQLITE_WRITE_MUTEX_WORKER_DATA_KEY] as SharedArrayBuffer;
  const ownerToken = Number(workerMutexData[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]);
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const lock = new Int32Array(workerData.mutex);
    if (Atomics.compareExchange(lock, 0, 0, workerData.ownerToken) !== 0) {
      throw new Error("test worker could not acquire mutex");
    }
    parentPort.postMessage("locked");
    setInterval(() => {}, 60_000);
  `, {
    eval: true,
    workerData: { mutex, ownerToken },
  });

  await new Promise<void>((resolve, reject) => {
    worker.once("message", () => resolve());
    worker.once("error", reject);
  });
  assert.equal(isSqliteWriteMutexHeld(), true);

  await worker.terminate();
  assert.equal(isSqliteWriteMutexHeld(), true, "worker exit alone leaves the SAB owner token behind");
  assert.equal(forceReleaseSqliteWriteMutexOwner(ownerToken + 1), false, "another worker cannot release it");
  assert.equal(forceReleaseSqliteWriteMutexOwner(ownerToken), true);
  assert.equal(isSqliteWriteMutexHeld(), false);

  withSqliteWriteMutexSync(() => undefined);
});

test("supervisor finishes a dead worker's interrupted release without touching a live owner", () => {
  const data = sqliteWriteMutexWorkerData();
  const view = new Int32Array(data[SQLITE_WRITE_MUTEX_WORKER_DATA_KEY] as SharedArrayBuffer);
  const owner = Number(data[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]);
  assert.equal(Atomics.compareExchange(view, 0, 0, -owner), 0);
  try {
    assert.equal(forceReleaseSqliteWriteMutexOwner(owner + 1), false);
    assert.equal(isSqliteWriteMutexHeld(), true);
    assert.equal(forceReleaseSqliteWriteMutexOwner(owner), true);
    withSqliteWriteMutexSync(() => undefined);
  } finally {
    forceReleaseSqliteWriteMutexOwner(owner);
  }
});

test("four concurrent workers with busy_timeout=0 never see SQLITE_BUSY", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "discogenius-write-mutex-"));
  const dbPath = path.join(folder, "test.db");
  const workerPath = new URL("../services/commands/worker/command-worker-bootstrap.mjs", import.meta.url);
  const fixturePath = new URL("./sqlite-write-mutex.fixture.ts", import.meta.url).href;

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`CREATE TABLE writes (
    owner TEXT NOT NULL, seq INTEGER NOT NULL, committed INTEGER NOT NULL DEFAULT 0)`);

  const names = ["refresh-artist-1", "refresh-artist-2", "match-providers", "curate-artist"];
  const iterations = 25;
  const betterSqlitePath = createRequire(import.meta.url).resolve("better-sqlite3");
  const mutex = getOrCreateSqliteWriteMutexSab();

  const terminations: Array<Promise<unknown>> = [];
  try {
    const results = await Promise.all(names.map((name) => new Promise<{
      name: string; errors: string[];
    }>((resolve, reject) => {
      const worker = new Worker(workerPath, {
        workerData: {
          __entry: fixturePath,
          ...sqliteWriteMutexWorkerData(),
          name,
          iterations,
          dbPath,
          betterSqlitePath,
          mutex,
          [SQLITE_WRITE_MUTEX_WORKER_DATA_KEY]: mutex,
        },
      });
      worker.on("message", (message: { kind?: string; name?: string; errors?: string[] }) => {
        if (message.kind === "finished") {
          resolve({ name: message.name!, errors: message.errors! });
          terminations.push(worker.terminate());
        }
      });
      worker.on("error", reject);
    })));

    for (const result of results) {
      assert.deepEqual(result.errors, [], `${result.name} hit no SQLITE_BUSY`);
    }
    const rows = db.prepare("SELECT COUNT(*) AS total, SUM(committed) AS done FROM writes")
      .get() as { total: number; done: number };
    assert.equal(rows.total, names.length * iterations);
    assert.equal(rows.done, names.length * iterations);
  } finally {
    await Promise.allSettled(terminations);
    db.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});


test("an interrupted diagnostic counter update cannot block an empty writer queue", () => {
  const view = new Int32Array(getOrCreateSqliteWriteMutexSab());
  const prior = Atomics.load(view, 3);
  Atomics.store(view, 3, 1);
  try {
    assert.equal(withSqliteWriteMutexSync(() => "written"), "written");
  } finally {
    Atomics.store(view, 3, prior);
  }
});

test("worker thread hold and release updates shared grace window observed by main thread", { timeout: 10_000 }, async () => {
  resetSqliteWriteGateContentionForTests();
  const holder = holdWorker("worker-grace-window");
  try {
    await holder.acquired;
    assert.equal(isSqliteWriteMutexHeld(), true);
    assert.equal(isSqliteWriteGateContended(), true);

    // Hold for > 1000ms so that the recorded hold duration qualifies for the grace period
    await new Promise((resolve) => setTimeout(resolve, 1050));
    holder.worker.postMessage("release");
    await new Promise((resolve) => holder.worker.once("exit", resolve));

    assert.equal(isSqliteWriteMutexHeld(), false);

    // Main thread observes the grace period recorded into the shared view by the worker thread
    const now = Date.now();
    assert.equal(isSqliteWriteGateContended(now), true, "main thread must observe grace window written by worker thread");
    assert.equal(isSqliteWriteGateContended(now + 65_000), false, "grace window must expire after grace period");
  } finally {
    await holder.worker.terminate();
    forceReleaseSqliteWriteMutexOwner(holder.token);
    resetSqliteWriteGateContentionForTests();
  }
});

test("write gate shield expires when hold duration exceeds shield cap", () => {
  resetSqliteWriteGateContentionForTests();
  const actualNow = Date.now;
  const simulatedNow = 1_800_000_000_000;
  Date.now = () => simulatedNow;
  try {
    withSqliteWriteMutexSync(() => {
      // Just acquired
      assert.equal(isSqliteWriteGateContended(simulatedNow), true);
      // Within cap (e.g. 30 seconds into cap)
      assert.equal(isSqliteWriteGateContended(simulatedNow + 30_000), true);
      // Exceeds cap (e.g. 120s + 1ms)
      assert.equal(
        isSqliteWriteGateContended(simulatedNow + DEFAULT_WRITE_GATE_SHIELD_CAP_MS + 1),
        false,
        "watchdog recovery must not be shielded when gate hold exceeds cap",
      );
    }, "test:hold-cap");
  } finally {
    Date.now = actualNow;
    resetSqliteWriteGateContentionForTests();
  }
});

test("per-label write-lock hold stats track grants, hold durations, and sort worst offenders first", () => {
  resetSqliteWriteMutexStatsForTests();
  const actualNow = Date.now;
  let now = 1_800_000_010_000;
  Date.now = () => now;
  try {
    withSqliteWriteMutexSync(() => { now += 12; }, "scan:clear-unmapped");
    withSqliteWriteMutexSync(() => { now += 18; }, "scan:clear-unmapped");
    withSqliteWriteMutexSync(() => { now += 45; }, "curation:library");
    withSqliteWriteMutexSync(() => { now += 5; }, "stats:refresh");

    const diag = sqliteWriteMutexDiagnostics();
    assert.equal(diag.grants, 4);
    assert.equal(diag.totalHoldMs, 80);
    assert.equal(diag.averageHoldMs, 20);
    assert.equal(diag.longestHoldMs, 45);
    assert.equal(diag.longestHoldLabel, "curation:library");
    assert.deepEqual(
      diag.byLabel.map((entry) => ({
        label: entry.label,
        grants: entry.grants,
        totalHoldMs: entry.totalHoldMs,
        maxHoldMs: entry.maxHoldMs,
        averageHoldMs: entry.averageHoldMs,
      })),
      [
        { label: "curation:library", grants: 1, totalHoldMs: 45, maxHoldMs: 45, averageHoldMs: 45 },
        { label: "scan:clear-unmapped", grants: 2, totalHoldMs: 30, maxHoldMs: 18, averageHoldMs: 15 },
        { label: "stats:refresh", grants: 1, totalHoldMs: 5, maxHoldMs: 5, averageHoldMs: 5 },
      ],
    );

    resetSqliteWriteMutexStatsForTests();
    const afterReset = sqliteWriteMutexDiagnostics();
    assert.equal(afterReset.grants, 0);
    assert.equal(afterReset.totalHoldMs, 0);
    assert.deepEqual(afterReset.byLabel, []);
  } finally {
    Date.now = actualNow;
  }
});

test("ungated SQL labels fold to verb + table and long labels keep one slot", () => {
  resetSqliteWriteMutexStatsForTests();
  const longLabel = `artwork:${"é".repeat(120)}`;
  try {
    withSqliteWriteMutexSync(() => {}, "UPDATE TrackFiles SET quality = ? WHERE id = ?");
    withSqliteWriteMutexSync(() => {}, "\n  update   TrackFiles\n SET modified_at = ? WHERE id = ?");
    withSqliteWriteMutexSync(() => {}, 'INSERT OR IGNORE INTO "UnmappedFiles" (file_path) VALUES (?)');
    withSqliteWriteMutexSync(() => {}, longLabel);
    withSqliteWriteMutexSync(() => {}, longLabel);

    const grantsByLabel = Object.fromEntries(sqliteWriteMutexDiagnostics().byLabel.map((entry) => [entry.label, entry.grants]));
    assert.equal(grantsByLabel["sql:UPDATE TrackFiles"], 2);
    assert.equal(grantsByLabel["sql:INSERT OR IGNORE INTO UnmappedFiles"], 1);
    const longEntries = Object.entries(grantsByLabel).filter(([label]) => label.startsWith("artwork:"));
    assert.deepEqual(longEntries.map(([, grants]) => grants), [2]);
  } finally {
    resetSqliteWriteMutexStatsForTests();
  }
});

async function slowWaits(jumps: number, jumpMs: number): Promise<string[]> {
  const actualNow = Date.now;
  let offset = 0;
  Date.now = () => actualNow() + offset;
  const warnings: string[] = [];
  const actualWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  registerSqliteWriteHoldBudget("retag:album-apply", {
    maxHoldMs: 10_000,
    reason: "test simulates a 6s hold via clock jumps to verify slow-wait logging",
  });
  try {
    const holder = withSqliteWriteMutexAsync(async () => {
      for (let index = 0; index < jumps; index++) {
        await new Promise((resolve) => setTimeout(resolve, 110));
        offset += jumpMs;
      }
    }, "retag:album-apply");
    const waiter = withSqliteWriteMutexAsync(() => "claimed", "download:claim");
    const quick = withSqliteWriteMutexAsync(() => "quick", "download:progress");
    assert.equal(await waiter, "claimed");
    await holder;
    await quick;
  } finally {
    clearSqliteWriteHoldBudgetOverride("retag:album-apply");
    Date.now = actualNow;
    console.warn = actualWarn;
  }
  return warnings.filter((line) => line.startsWith("[SQLITE-WRITE]"));
}

test("a writer that waits more than five seconds logs its wait and the holder that blocked it", async () => {
  const slow = await slowWaits(25, 250);
  assert.equal(slow.length, 2, slow.join("\n"));
  assert.match(slow[0], /^\[SQLITE-WRITE\] download:claim waited (\d+)ms for the writer mutex \(acquired\); held by: retag:album-apply ~\d+ms$/);
  assert.ok(Number(/waited (\d+)ms/.exec(slow[0])![1]) >= 6_000);
  assert.match(slow[1], /download:progress waited \d+ms .*held by: .*retag:album-apply/);
});

test("a writer whose own thread did not run for seconds does not blame the holder", async () => {
  const [line] = await slowWaits(1, 6_000);
  assert.match(line, /^\[SQLITE-WRITE\] download:claim waited \d+ms .*held by: own thread busy ~6\d{3}ms/);
});

test("a writer that waits under five seconds logs nothing", async () => {
  const warnings: string[] = [];
  const actualWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const holder = withSqliteWriteMutexAsync(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }, "retag:album-apply");
    await withSqliteWriteMutexAsync(() => undefined, "download:claim");
    await holder;
  } finally {
    console.warn = actualWarn;
  }
  assert.deepEqual(warnings.filter((line) => line.startsWith("[SQLITE-WRITE]")), []);
});

test("a free mutex is not held back for a queued writer whose thread is busy", { timeout: 10_000 }, async () => {
  const first = holdWorker("first holder");
  let behind: ReturnType<typeof holdWorker> | null = null;
  try {
    await first.acquired;
    const busyThreadWrite = withSqliteWriteMutexAsync(() => "main", "test:busy-thread-writer");
    behind = holdWorker("worker behind a busy thread");
    await behind.queued;
    first.worker.postMessage("release");
    // The HTTP thread runs a slow synchronous read and cannot claim its turn.
    const busyUntil = Date.now() + 1_000;
    while (Date.now() < busyUntil && sqliteWriteMutexDiagnostics().heldByLabel !== "worker behind a busy thread") { /* busy */ }
    assert.equal(sqliteWriteMutexDiagnostics().heldByLabel, "worker behind a busy thread");
    behind.worker.postMessage("release");
    assert.equal(await busyThreadWrite, "main");
  } finally {
    for (const holder of [first, behind]) {
      if (!holder) continue;
      await holder.worker.terminate();
      forceReleaseSqliteWriteMutexOwner(holder.token);
    }
  }
});

test("a queued heartbeat on a busy thread does not hold a free mutex back from an ordinary writer", { timeout: 10_000 }, async () => {
  const first = holdWorker("first holder");
  let behind: ReturnType<typeof holdWorker> | null = null;
  try {
    await first.acquired;
    const busyHeartbeat = withSqliteWriteMutexAsync(() => "heartbeat", "command:heartbeat");
    behind = holdWorker("ordinary worker");
    await behind.queued;
    first.worker.postMessage("release");
    const busyUntil = Date.now() + 1_000;
    while (Date.now() < busyUntil && sqliteWriteMutexDiagnostics().heldByLabel !== "ordinary worker") { /* busy */ }
    assert.equal(sqliteWriteMutexDiagnostics().heldByLabel, "ordinary worker");
    behind.worker.postMessage("release");
    assert.equal(await busyHeartbeat, "heartbeat");
  } finally {
    for (const holder of [first, behind]) {
      if (!holder) continue;
      await holder.worker.terminate();
      forceReleaseSqliteWriteMutexOwner(holder.token);
    }
  }
});

test("lease heartbeats are granted before ordinary writers that queued earlier", { timeout: 10_000 }, async () => {
  const order: string[] = [];
  const holders: ReturnType<typeof holdWorker>[] = [];
  registerSqliteWriteHoldBudget("test:hold-until-writers-queue", {
    maxHoldMs: 5_000,
    reason: "test holds mutex while spawning four worker threads",
  });
  try {
    await withSqliteWriteMutexAsync(async () => {
      for (const name of ["test:ordinary-write", "download:heartbeat", "test:later-write", "command:heartbeat"]) {
        const holder = holdWorker(name, () => { order.push(name); holder.worker.postMessage("release"); });
        holders.push(holder);
        await holder.queued;
      }
    }, "test:hold-until-writers-queue");
    await Promise.all(holders.map((holder) => holder.acquired));
    assert.deepEqual(order, ["download:heartbeat", "command:heartbeat", "test:ordinary-write", "test:later-write"]);
  } finally {
    clearSqliteWriteHoldBudgetOverride("test:hold-until-writers-queue");
    for (const holder of holders) {
      await holder.worker.terminate();
      forceReleaseSqliteWriteMutexOwner(holder.token);
    }
  }
});

test("hold budget fails tests by default at 250ms, supports per-label override with reason, and logs once per hour in prod", async () => {
  const actualNow = Date.now;
  const prevMultiplier = process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER;
  process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER = "1";
  let now = 1_900_000_000_000;
  Date.now = () => now;
  const warnings: string[] = [];
  const actualWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  resetSqliteWriteMutexStatsForTests();
  resetSqliteWriteHoldBudgetWarningsForTests();
  try {
    assert.throws(
      () => withSqliteWriteMutexSync(() => { now += DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS + 10; }, "test:budget-exceeded"),
      (error: unknown) => error instanceof SqliteWriteHoldBudgetError
        && error.label === "test:budget-exceeded"
        && error.heldMs === DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS + 10
        && error.budgetMs === DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
    );
    assert.equal(isSqliteWriteMutexHeld(), false);

    assert.throws(
      () => registerSqliteWriteHoldBudget("test:budget-override", { maxHoldMs: 500, reason: "   " }),
      /requires a non-empty reason/,
    );
    registerSqliteWriteHoldBudget("test:budget-override", {
      maxHoldMs: 500,
      reason: "unit test verifies per-label budget override",
    });
    withSqliteWriteMutexSync(() => { now += 400; }, "test:budget-override");
    assert.throws(
      () => withSqliteWriteMutexSync(() => { now += 550; }, "test:budget-override"),
      SqliteWriteHoldBudgetError,
    );

    setSqliteWriteHoldBudgetTestModeForTests(false);
    withSqliteWriteMutexSync(() => { now += 300; }, "test:prod-budget");
    withSqliteWriteMutexSync(() => { now += 350; }, "test:prod-budget");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[SQLITE-WRITE\] hold budget exceeded: test:prod-budget held 300ms \(budget 250ms\)$/);

    now += 60 * 60 * 1000 + 1;
    withSqliteWriteMutexSync(() => { now += 260; }, "test:prod-budget");
    assert.equal(warnings.length, 2);

    resetSqliteWriteMutexStatsForTests();
    for (let i = 0; i < 19; i += 1) {
      withSqliteWriteMutexSync(() => { now += 2; }, "test:p95-label");
    }
    withSqliteWriteMutexSync(() => { now += 120; }, "test:p95-label");
    const entry = sqliteWriteMutexDiagnostics().byLabel.find((item) => item.label === "test:p95-label");
    assert.ok(entry);
    assert.equal(entry.grants, 20);
    assert.equal(entry.maxHoldMs, 120);
    assert.ok(entry.p95HoldMs >= 2 && entry.p95HoldMs <= 5, `expected p95 around 2-5ms, got ${entry.p95HoldMs}`);
  } finally {
    clearSqliteWriteHoldBudgetOverride("test:budget-override");
    setSqliteWriteHoldBudgetTestModeForTests(null);
    if (prevMultiplier === undefined) delete process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER;
    else process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER = prevMultiplier;
    resetSqliteWriteHoldBudgetWarningsForTests();
    Date.now = actualNow;
    console.warn = actualWarn;
  }
});

test("dynamic entity-id write-lock labels fold into bounded SAB buckets without overflowing or leaking warnings", () => {
  const actualNow = Date.now;
  let now = 1_950_000_000_000;
  Date.now = () => now;
  const warnings: string[] = [];
  const actualWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  resetSqliteWriteMutexStatsForTests();
  resetSqliteWriteHoldBudgetWarningsForTests();
  setSqliteWriteHoldBudgetTestModeForTests(false);
  try {
    const providers = ["tidal", "deezer", "apple-music", "youtube-music"] as const;
    for (let i = 0; i < 600; i += 1) {
      const provider = providers[i % providers.length];
      const albumId = provider === "youtube-music" ? `MPREb_release_${i}` : String(10_000 + i);
      withSqliteWriteMutexSync(() => { now += 1; }, `rematch-stored-release:${provider}:${albumId}`);
    }
    withSqliteWriteMutexSync(() => { now += 300; }, "rematch-stored-release:tidal:999999");
    withSqliteWriteMutexSync(() => { now += 300; }, "rematch-stored-release:tidal:888888");
    withSqliteWriteMutexSync(() => { now += 1; }, "sync:5808597d-6de3-431e-8480-e78f32c3177e");
    withSqliteWriteMutexSync(() => { now += 1; }, "sync:8e66ea2b-b57b-47d9-8df0-df4630aeb8e5");
    withSqliteWriteMutexSync(() => { now += 1; }, "route:v1:album");
    withSqliteWriteMutexSync(() => { now += 1; }, "batch:test:backlog");

    const diag = sqliteWriteMutexDiagnostics();
    const rematchEntries = diag.byLabel.filter((entry) => entry.label.startsWith("rematch-stored-release:"));
    assert.deepEqual(
      rematchEntries.map((entry) => [entry.label, entry.grants]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ["rematch-stored-release:apple-music", 150],
        ["rematch-stored-release:deezer", 150],
        ["rematch-stored-release:tidal", 152],
        ["rematch-stored-release:youtube-music", 150],
      ],
    );
    assert.equal(diag.byLabel.find((entry) => entry.label === "sync:*")?.grants, 2);
    assert.equal(diag.byLabel.find((entry) => entry.label === "route:v1:album")?.grants, 1);
    assert.equal(diag.byLabel.find((entry) => entry.label === "batch:test:backlog")?.grants, 1);
    assert.equal(diag.longestHoldLabel, "rematch-stored-release:tidal");
    assert.equal(warnings.length, 1, "folded dynamic labels share one hourly budget warning cooldown");
  } finally {
    setSqliteWriteHoldBudgetTestModeForTests(null);
    resetSqliteWriteHoldBudgetWarningsForTests();
    resetSqliteWriteMutexStatsForTests();
    Date.now = actualNow;
    console.warn = actualWarn;
  }
});

test("sqliteWritePressure reports queued writers, slow waits (>=100ms), slow active/recent holds (>=250ms), and stays false for brief uncontended writes", async () => {
  const actualNow = Date.now;
  let now = 1_960_000_000_000;
  Date.now = () => now;
  resetSqliteWriteGateContentionForTests();
  resetSqliteWriteMutexStatsForTests();
  try {
    assert.equal(sqliteWritePressure(now), false, "idle mutex has no write pressure");

    // Brief uncontended write (< 250ms, 0 waiters) must NOT report pressure (even while held).
    withSqliteWriteMutexSync(() => {
      assert.equal(sqliteWritePressure(now), false, "0ms uncontended write must not report pressure");
      now += 15;
      assert.equal(sqliteWritePressure(now), false, "15ms uncontended write must not report pressure");
    }, "test:fast-write");
    assert.equal(sqliteWritePressure(now), false, "completed fast write leaves no pressure");

    // Active hold >= 250ms reports pressure while held and during the post-release grace window.
    withSqliteWriteMutexSync(() => {
      now += 260;
      assert.equal(sqliteWritePressure(now), true, "active hold >= 250ms must report pressure");
    }, "test:slow-hold");
    assert.equal(sqliteWritePressure(now), true, "recent >= 250ms release must keep pressure active");
    assert.equal(sqliteWritePressure(now + 20_000), false, "pressure must expire after grace window");

    // A queued writer reports pressure immediately while waiting.
    resetSqliteWriteGateContentionForTests();
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstHold = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const entered = new Promise<void>((resolve) => { firstEntered = resolve; });
    Date.now = actualNow;
    const first = withSqliteWriteMutexAsync(async () => {
      firstEntered();
      await firstHold;
    }, "test:pressure-holder");
    await entered;
    const second = withSqliteWriteMutexAsync(() => undefined, "test:pressure-waiter");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sqliteWritePressure(), true, "queued writer must report write pressure");
    releaseFirst();
    await Promise.all([first, second]);

    // A slow acquire wait (>= 100ms in CURRENT_WAIT_MS_INDEX) reports pressure while held.
    resetSqliteWriteGateContentionForTests();
    const view = new Int32Array(getOrCreateSqliteWriteMutexSab());
    Atomics.store(view, 16, 120); // CURRENT_WAIT_MS_INDEX
    try {
      assert.equal(sqliteWritePressure(), true, "current wait >= 100ms must report write pressure");
    } finally {
      Atomics.store(view, 16, 0);
    }
  } finally {
    Date.now = actualNow;
    resetSqliteWriteGateContentionForTests();
    resetSqliteWriteMutexStatsForTests();
  }
});
