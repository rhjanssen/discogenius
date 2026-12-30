import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("file-pass-pool");
const { dbModule } = await openActiveSchemaDb();

const config = await import("../config/config.js");
const pool = await import("./file-pass-pool.js");

after(() => {
  closeActiveSchemaDb(dbModule, tempDir);
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("maxFilePassWorkers computes half-CPU default capped at 6 and honors explicit file_pass_workers", () => {
  const previous = config.getConfigSection("quality").file_pass_workers;
  try {
    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: 0 });
    assert.equal(pool.maxFilePassWorkers(1), 1);
    assert.equal(pool.maxFilePassWorkers(2), 1);
    assert.equal(pool.maxFilePassWorkers(4), 2);
    assert.equal(pool.maxFilePassWorkers(8), 4);
    assert.equal(pool.maxFilePassWorkers(12), 6);
    assert.equal(pool.maxFilePassWorkers(32), 6, "auto cap must not exceed 6");

    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: 3 });
    assert.equal(pool.maxFilePassWorkers(16), 3, "explicit quality.file_pass_workers overrides auto cap");
    assert.equal(pool.maxFilePassWorkers(2), 2, "explicit override still clamps to available CPUs");

    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: 8 });
    assert.equal(pool.maxFilePassWorkers(16), 8, "explicit override may exceed auto cap of 6");

    assert.equal("isRotationalPath" in pool, false, "sysfs rotational probe must be removed");
  } finally {
    config.updateConfig("quality", { ...config.getConfigSection("quality"), file_pass_workers: previous });
  }
});

test("runAdaptivePool starts at 1, ramps +1 every 3 consecutive fast completions, and respects maxConcurrency", async () => {
  const trajectory: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const completed: number[] = [];

  await pool.runAdaptivePool(
    Array.from({ length: 18 }, (_, i) => i),
    {
      maxConcurrency: 4,
      sampleMediaLatencyMs: () => 25,
      isDbContended: () => false,
      isImportActive: () => false,
      onConcurrencyChange: (c) => trajectory.push(c),
    },
    async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(10);
      inFlight -= 1;
      completed.push(item);
    },
  );

  assert.equal(completed.length, 18);
  assert.deepEqual(trajectory, [2, 3, 4], "must ramp 1 -> 2 -> 3 -> 4 after every 3 consecutive fast completions");
  assert.equal(peak, 4, "pool must actually execute up to 4 concurrent workers after ramp-up");
});

test("runAdaptivePool resets fast streak in the neutral 200..1000ms band without ramping or halving", async () => {
  const trajectory: number[] = [];
  let latencyMs = 50;
  let index = 0;

  await pool.runAdaptivePool(
    Array.from({ length: 8 }, (_, i) => i),
    {
      maxConcurrency: 4,
      sampleMediaLatencyMs: () => latencyMs,
      isDbContended: () => false,
      isImportActive: () => false,
      onConcurrencyChange: (c) => trajectory.push(c),
    },
    async () => {
      index += 1;
      // 2 fast (<200ms), then 1 neutral (500ms), repeated — never reaches 3 consecutive fast completions.
      latencyMs = index % 3 === 0 ? 500 : 50;
    },
  );

  assert.deepEqual(trajectory, [], "neutral-latency completions must reset the fast streak without ramping");
});

test("runAdaptivePool immediately halves concurrency on slow I/O, DB pressure, or active import", async () => {
  const cases: Array<{
    name: string;
    trigger: () => void;
    clear: () => void;
  }> = [];

  let latencyMs = 20;
  let dbContended = false;
  let importActive = false;

  cases.push(
    { name: "slow media (>1000ms)", trigger: () => { latencyMs = 1200; }, clear: () => { latencyMs = 20; } },
    { name: "sqliteWritePressure", trigger: () => { dbContended = true; }, clear: () => { dbContended = false; } },
    { name: "active/pending import", trigger: () => { importActive = true; }, clear: () => { importActive = false; } },
  );

  for (const scenario of cases) {
    latencyMs = 20;
    dbContended = false;
    importActive = false;

    const trajectory: number[] = [];
    let triggered = false;
    let processed = 0;

    await pool.runAdaptivePool(
      Array.from({ length: 6 }, (_, i) => i),
      {
        maxConcurrency: 4,
        initialConcurrency: 4,
        sampleMediaLatencyMs: () => latencyMs,
        isDbContended: () => dbContended,
        isImportActive: () => importActive,
        onConcurrencyChange: (c) => {
          trajectory.push(c);
        },
      },
      async () => {
        processed += 1;
        if (!triggered) {
          triggered = true;
          scenario.trigger();
        } else {
          // Wait briefly so the first completion observes the trigger while the rest finish after clear.
          await delay(15);
          scenario.clear();
        }
      },
    );

    assert.equal(processed, 6, `${scenario.name}: all items must finish`);
    assert.equal(trajectory[0], 2, `${scenario.name}: must immediately halve 4 -> 2, saw ${JSON.stringify(trajectory)}`);
  }
});

test("runAdaptivePool halves down to 1 on sustained contention and propagates the first error cleanly", async () => {
  const trajectory: number[] = [];
  await pool.runAdaptivePool(
    Array.from({ length: 4 }, (_, i) => i),
    {
      maxConcurrency: 4,
      initialConcurrency: 4,
      sampleMediaLatencyMs: () => 1500,
      isDbContended: () => false,
      isImportActive: () => false,
      onConcurrencyChange: (c) => trajectory.push(c),
    },
    async () => {
      await delay(5);
    },
  );
  assert.deepEqual(trajectory, [2, 1], "sustained slow I/O must halve 4 -> 2 -> 1");

  const started: number[] = [];
  await assert.rejects(
    pool.runAdaptivePool(
      [1, 2, 3, 4],
      {
        maxConcurrency: 2,
        sampleMediaLatencyMs: () => 10,
        isDbContended: () => false,
        isImportActive: () => false,
      },
      async (item) => {
        started.push(item);
        if (item === 2) throw new Error("boom");
      },
    ),
    /boom/,
  );
  assert.deepEqual(started, [1, 2], "error must stop pulling further items");
});

test("mapStagedFiles keeps the order and lets running files finish before it fails", async () => {
  assert.deepEqual(await pool.mapStagedFiles([30, 5, 15], async (ms, index) => {
    await delay(ms);
    return `${index}:${ms}`;
  }), ["0:30", "1:5", "2:15"]);

  const finished: string[] = [];
  await assert.rejects(pool.mapStagedFiles(["slow", "broken", "last"], async (file) => {
    if (file === "broken") throw new Error("unreadable");
    await delay(20);
    finished.push(file);
  }), /unreadable/);
  assert.deepEqual(finished.sort(), ["last", "slow"]);
});
