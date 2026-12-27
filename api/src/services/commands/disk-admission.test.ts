import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  claimFileMutationOwner,
  configureHddIoLimit,
  currentDiskAdmissionCommandId,
  diskAdmissionSnapshot,
  diskAdmissionWorkerData,
  DISK_ADMISSION_KEY,
  DISK_ADMISSION_OWNER_KEY,
  effectiveIoLimit,
  enterWriteGate,
  hddIoLimit,
  isFileMutationOwnedByLiveThread,
  mediaIoLatencyEwmaMs,
  mediaIoWaiters,
  releaseExitedDiskAdmissionOwner,
  releaseFileMutationOwner,
  resetMediaIoTelemetryForTests,
  albumFolderLane,
  withAlbumFolder,
  withAlbumFolders,
  withDiskAdmissionCommand,
  withHddIoPermit,
  type DiskAdmissionMeta,
} from "./disk-admission.js";
import { withMediaFileLock, withMediaFileLocks } from "../mediafiles/media-file-lock.js";

function distinctFolders(prefix: string, count: number): string[] {
  const chosen: string[] = [];
  const lanes = new Set<number>();
  for (let index = 0; chosen.length < count && index < 10000; index += 1) {
    const folder = `${prefix}-${index}`;
    const lane = albumFolderLane(folder);
    if (lanes.has(lane)) continue;
    lanes.add(lane);
    chosen.push(folder);
  }
  if (chosen.length !== count) throw new Error(`could not find ${count} distinct folder lanes`);
  return chosen;
}

function laneWaiterCount(folder: string): number {
  const data = diskAdmissionWorkerData();
  const view = new Int32Array(data[DISK_ADMISSION_KEY] as SharedArrayBuffer);
  const lane = albumFolderLane(folder);
  const base = 13 + lane * 5;
  return Atomics.load(view, base + 1) + Atomics.load(view, base + 2);
}

const retag = (commandId: number): DiskAdmissionMeta => ({ role: "retag", commandId, reason: "retag file" });
const importing = (commandId: number): DiskAdmissionMeta => ({ role: "import", commandId, reason: "import file" });
const renaming = (commandId: number): DiskAdmissionMeta => ({ role: "rename", commandId });

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2000) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

test("a retag and an import of a different album both progress", async () => {
  const [albumA, albumB] = distinctFolders("/library/parallel", 2);
  let retagHolding = false;
  let sawRetagHolding = false;
  const retagTask = withAlbumFolder(albumA, retag(1), async () => {
    retagHolding = true;
    await delay(60);
    retagHolding = false;
  });
  await waitFor(() => diskAdmissionSnapshot().holders.some((holder) => holder.commandId === 1), "retag holder");
  await withAlbumFolder(albumB, importing(2), async () => {
    sawRetagHolding = retagHolding;
  });
  assert.equal(sawRetagHolding, true);
  await retagTask;
  assert.equal(diskAdmissionSnapshot().holders.length, 0);
});

test("the same album folder never has two writers, and a waiting import goes first", async () => {
  const folder = "/library/shared-album";
  let writers = 0;
  let maxWriters = 0;
  const order: string[] = [];
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const first = withAlbumFolder(folder, retag(11), async () => {
    writers += 1;
    maxWriters = Math.max(maxWriters, writers);
    order.push("hold");
    await hold;
    writers -= 1;
  });
  await waitFor(() => diskAdmissionSnapshot().holders.some((holder) => holder.commandId === 11), "first holder");
  let importEntered = false;
  const imported = withAlbumFolder(folder, importing(12), async () => {
    importEntered = true;
    writers += 1;
    maxWriters = Math.max(maxWriters, writers);
    order.push("import");
    await delay(20);
    writers -= 1;
  });
  const second = withAlbumFolder(folder, retag(13), async () => {
    writers += 1;
    maxWriters = Math.max(maxWriters, writers);
    order.push("retag");
    writers -= 1;
  });
  await waitFor(() => diskAdmissionSnapshot().waits.filter((wait) => wait.kind === "folder").length >= 2, "both waiters");
  const waiting = diskAdmissionSnapshot().waits.map((wait) => wait.reason);
  assert.ok(waiting.some((reason) => reason.includes("album folder lock held by retag command 11")));
  assert.equal(importEntered, false);
  releaseHold();
  await imported;
  assert.deepEqual(order, ["hold", "import"]);
  await second;
  await first;
  assert.deepEqual(order, ["hold", "import", "retag"]);
  assert.equal(maxWriters, 1);
  assert.equal(diskAdmissionSnapshot().holders.length, 0);
  assert.equal(diskAdmissionSnapshot().waits.length, 0);
});

test("the HDD I/O limit is a global cap across album folders", async () => {
  const previous = hddIoLimit();
  const [ioA, ioB] = distinctFolders("/library/io", 2);
  try {
    configureHddIoLimit(1);
    let inside = 0;
    let maxInside = 0;
    const run = (folder: string, commandId: number) => withAlbumFolder(folder, retag(commandId), () => withHddIoPermit(retag(commandId), async () => {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
      await delay(40);
      inside -= 1;
    }));
    const first = run(ioA, 21);
    await waitFor(() => diskAdmissionSnapshot().ioInUse === 1, "first permit");
    const second = run(ioB, 22);
    await waitFor(() => diskAdmissionSnapshot().waits.some((wait) => wait.kind === "io"), "io waiter");
    const reason = diskAdmissionSnapshot().waits.find((wait) => wait.kind === "io")?.reason ?? "";
    assert.match(reason, /HDD I\/O permit \(1\/1 in use\)/);
    await Promise.all([first, second]);
    assert.equal(maxInside, 1);

    configureHddIoLimit(2);
    maxInside = 0;
    await Promise.all([run(ioA, 23), run(ioB, 24)]);
    assert.equal(maxInside, 2);
    assert.equal(hddIoLimit(), 2);
    configureHddIoLimit(100);
    assert.equal(hddIoLimit(), 8);
    configureHddIoLimit(0);
    assert.equal(hddIoLimit(), 1);
  } finally {
    configureHddIoLimit(previous);
  }
});

test("lock order is folder, then I/O permit, then the write gate", async () => {
  const folder = "/library/order";
  await assert.rejects(withHddIoPermit(retag(1), async () => undefined), /without an album folder lock/);
  await withAlbumFolder(folder, retag(1), async () => {
    await withHddIoPermit(retag(1), async () => {
      assert.throws(() => enterWriteGate(() => undefined), /I\/O permit is held/);
      assert.throws(() => configureHddIoLimit(2), /permits are held/);
    });
    enterWriteGate(() => {
      assert.equal(diskAdmissionSnapshot().ioInUse, 0);
    });
    await assert.rejects(withAlbumFolder("/library/other", retag(1), async () => undefined), /nested album folder lock/);
    await withAlbumFolder(`${folder}/`, retag(1), async () => undefined);
  });
  await assert.rejects(
    enterWriteGate(() => withAlbumFolder("/library/from-gate", retag(1), async () => undefined)),
    /write gate is held/,
  );
  await withAlbumFolder(folder, retag(1), async () => {
    await withHddIoPermit(retag(1), async () => {
      await assert.rejects(withAlbumFolder("/library/other", importing(2), async () => undefined), /I\/O permit is held/);
    });
  });
  let reentered = false;
  await withHddIoPermitCallSite(folder);
  assert.equal(reentered, false);
  await withAlbumFolder(folder, retag(1), () => withHddIoPermit(retag(1), () => withHddIoPermit(retag(1), async () => {
    reentered = true;
  })));
  assert.equal(reentered, true);

  async function withHddIoPermitCallSite(target: string): Promise<void> {
    await withAlbumFolder(target, retag(4), async () => {
      await withHddIoPermit(retag(4), async () => undefined);
    });
  }
});

test("renames of the same folder pair lock in one order", async () => {
  const left = "/library/left";
  const right = "/library/right";
  let overlap = 0;
  let maxOverlap = 0;
  const run = (commandId: number, folders: string[]) => withAlbumFolders(folders, renaming(commandId), async () => {
    overlap += 1;
    maxOverlap = Math.max(maxOverlap, overlap);
    await delay(30);
    overlap -= 1;
  });
  await Promise.all([
    run(1, [right, left]),
    run(2, [left, right]),
  ]);
  assert.equal(maxOverlap, 1);
});

test("randomized folder and permit interleaving does not deadlock", async () => {
  const previous = hddIoLimit();
  configureHddIoLimit(2);
  const folders = distinctFolders("/library/rand", 4);
  const roles = ["import", "retag", "rename", "rescan", "other"] as const;
  try {
    const tasks = Array.from({ length: 80 }, (_, index) => (async () => {
      const role = roles[index % roles.length];
      const meta: DiskAdmissionMeta = { role, commandId: 1000 + index };
      const first = folders[index % folders.length];
      const second = folders[(index + 1 + (index % 3)) % folders.length];
      const body = async () => {
        if (index % 2 === 0) {
          await withHddIoPermit(meta, async () => {
            await delay(index % 4);
          });
        } else {
          await delay(index % 3);
        }
        enterWriteGate(() => undefined);
      };
      if (index % 3 === 0) await withAlbumFolders([second, first], meta, body);
      else await withAlbumFolder(first, meta, body);
    })());
    const finished = Promise.all(tasks);
    const timeout = delay(5000).then(() => {
      throw new Error(`deadlock: ${JSON.stringify(diskAdmissionSnapshot())}`);
    });
    await Promise.race([finished, timeout]);
    assert.equal(diskAdmissionSnapshot().holders.length, 0);
    assert.equal(diskAdmissionSnapshot().ioInUse, 0);
    assert.equal(diskAdmissionSnapshot().waits.length, 0);
  } finally {
    configureHddIoLimit(previous);
  }
});

test("a dead worker's folder lock and I/O permit are released", async () => {
  const folder = "/library/dead-owner";
  const data = diskAdmissionWorkerData();
  const entry = fileURLToPath(new URL("./disk-admission.ts", import.meta.url));
  const worker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder, withHddIoPermit } = require(workerData.entry);
    setInterval(() => {}, 1000);
    withAlbumFolder(workerData.folder, { role: "retag", commandId: 7 }, () =>
      withHddIoPermit({ role: "retag", commandId: 7 }, async () => {
        parentPort.postMessage("held");
        await new Promise(() => {});
      })).catch((error) => parentPort.postMessage(String(error)));
  `, { eval: true, workerData: { ...data, entry, folder } });
  try {
    assert.deepEqual(await once(worker, "message"), ["held"]);
    let admitted = false;
    const next = withAlbumFolder(folder, importing(8), async () => {
      admitted = true;
    });
    await delay(40);
    assert.equal(admitted, false);
    const other = withAlbumFolder("/library/dead-owner-other", importing(9), async () => "open");
    assert.equal(await other, "open");
    await worker.terminate();
    releaseExitedDiskAdmissionOwner(Number(data[DISK_ADMISSION_OWNER_KEY]));
    await next;
    assert.equal(admitted, true);
    assert.equal(diskAdmissionSnapshot().ioInUse, 0);
  } finally {
    await worker.terminate();
    releaseExitedDiskAdmissionOwner(Number(data[DISK_ADMISSION_OWNER_KEY]));
  }
});

test("a tight permit reacquirer cannot starve a waiter", async () => {
  const previous = hddIoLimit();
  configureHddIoLimit(1);
  const [holderFolder, waiterFolder] = distinctFolders("/library/fifo", 2);
  const entry = fileURLToPath(new URL("./disk-admission.ts", import.meta.url));
  try {
    const retagTurns = await bargingTurns(entry, holderFolder, waiterFolder, "retag", "import");
    assert.ok(retagTurns <= 1, `retag reacquirer entered ${retagTurns} times before the import waiter`);
    const importTurns = await bargingTurns(entry, holderFolder, waiterFolder, "import", "retag");
    assert.ok(importTurns <= 33, `import reacquirer entered ${importTurns} times before the retag waiter`);
    assert.equal(diskAdmissionSnapshot().ioInUse, 0);
    assert.equal(diskAdmissionSnapshot().waits.length, 0);
  } finally {
    configureHddIoLimit(previous);
  }
});

test("an import passes retags that already wait for the I/O permit", async () => {
  const previous = hddIoLimit();
  configureHddIoLimit(1);
  const [held, retagFolder, importFolder] = distinctFolders("/library/import-first", 3);
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const order: string[] = [];
  try {
    const holder = withAlbumFolder(held, retag(1), () => withHddIoPermit(retag(1), () => hold));
    await waitFor(() => diskAdmissionSnapshot().ioInUse === 1, "holder permit");
    const waiting = (meta: DiskAdmissionMeta, folder: string) => withAlbumFolder(folder, meta, () => withHddIoPermit(meta, async () => { order.push(meta.role); }));
    const second = waiting(retag(2), retagFolder);
    await waitFor(() => diskAdmissionSnapshot().waits.some((wait) => wait.commandId === 2), "queued retag");
    const third = waiting(importing(3), importFolder);
    await waitFor(() => diskAdmissionSnapshot().waits.some((wait) => wait.commandId === 3), "queued import");
    releaseHold();
    await Promise.all([holder, second, third]);
    assert.deepEqual(order, ["import", "retag"]);
  } finally {
    releaseHold();
    configureHddIoLimit(previous);
  }
});

test("a dead permit waiter does not stall the ticket queue", async () => {
  const previous = hddIoLimit();
  configureHddIoLimit(1);
  const [heldFolder, queuedFolder, nextFolder] = distinctFolders("/library/fifo-dead", 3);
  const data = diskAdmissionWorkerData();
  const entry = fileURLToPath(new URL("./disk-admission.ts", import.meta.url));
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const holder = withAlbumFolder(heldFolder, retag(1), () => withHddIoPermit(retag(1), () => hold));
  await waitFor(() => diskAdmissionSnapshot().ioInUse === 1, "holder permit");
  const worker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder, withHddIoPermit } = require(workerData.entry);
    setInterval(() => {}, 1000);
    withAlbumFolder(workerData.folder, { role: "retag", commandId: 2, reason: "queued" }, () =>
      withHddIoPermit({ role: "retag", commandId: 2, reason: "queued" }, async () => {
        parentPort.postMessage("entered");
        await new Promise(() => {});
      })).catch((error) => parentPort.postMessage(String(error)));
  `, { eval: true, workerData: { ...data, entry, folder: queuedFolder } });
  try {
    await waitFor(() => diskAdmissionSnapshot().waits.some((wait) => wait.kind === "io" && wait.commandId === 2), "queued waiter");
    await worker.terminate();
    releaseExitedDiskAdmissionOwner(Number(data[DISK_ADMISSION_OWNER_KEY]));
    releaseHold();
    await holder;
    const next = await withAlbumFolder(nextFolder, importing(3), () => withHddIoPermit(importing(3), async () => "open"));
    assert.equal(next, "open");
    assert.equal(diskAdmissionSnapshot().ioInUse, 0);
  } finally {
    await worker.terminate();
    releaseExitedDiskAdmissionOwner(Number(data[DISK_ADMISSION_OWNER_KEY]));
    releaseHold();
    configureHddIoLimit(previous);
  }
});

test("a dead waiter's lane waiter count and I/O waiter count are cleared by releaseExitedDiskAdmissionOwner", async () => {
  const [folder] = distinctFolders("/library/dead-waiter-lane", 1);
  const entry = fileURLToPath(new URL("./disk-admission.ts", import.meta.url));
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const holder = withAlbumFolder(folder, retag(31), () => hold);
  await waitFor(() => diskAdmissionSnapshot().holders.some((h) => h.commandId === 31), "holder lane lock");

  const importWorkerData = diskAdmissionWorkerData();
  const importWorker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder } = require(workerData.entry);
    setInterval(() => {}, 1000);
    withAlbumFolder(workerData.folder, { role: "import", commandId: 32, reason: "dead-import-waiter" }, async () => {
      parentPort.postMessage("entered");
      await new Promise(() => {});
    }).catch((error) => parentPort.postMessage(String(error)));
  `, { eval: true, workerData: { ...importWorkerData, entry, folder } });

  try {
    await waitFor(
      () => diskAdmissionSnapshot().waits.some((wait) => wait.kind === "folder" && wait.commandId === 32),
      "folder import waiter",
    );
    assert.equal(laneWaiterCount(folder), 1);

    await importWorker.terminate();
    releaseExitedDiskAdmissionOwner(Number(importWorkerData[DISK_ADMISSION_OWNER_KEY]));

    releaseHold();
    await holder;

    assert.equal(diskAdmissionSnapshot().waits.length, 0);
    assert.equal(laneWaiterCount(folder), 0);

    const retagResult = await withAlbumFolder(folder, retag(33), async () => "retag-taken");
    assert.equal(retagResult, "retag-taken");
    assert.equal(diskAdmissionSnapshot().holders.length, 0);
  } finally {
    await importWorker.terminate();
    releaseExitedDiskAdmissionOwner(Number(importWorkerData[DISK_ADMISSION_OWNER_KEY]));
    releaseHold();
    await holder.catch(() => {});
  }

  const previous = hddIoLimit();
  configureHddIoLimit(1);
  const [ioHeldFolder, ioQueuedFolder, ioNextFolder] = distinctFolders("/library/dead-waiter-io", 3);
  let releaseIoHold: () => void = () => {};
  const ioHold = new Promise<void>((resolve) => { releaseIoHold = resolve; });
  const ioHolder = withAlbumFolder(ioHeldFolder, retag(41), () => withHddIoPermit(retag(41), () => ioHold));
  await waitFor(() => diskAdmissionSnapshot().ioInUse === 1, "io permit holder");

  const ioWorkerData = diskAdmissionWorkerData();
  const ioWorker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder, withHddIoPermit } = require(workerData.entry);
    setInterval(() => {}, 1000);
    withAlbumFolder(workerData.folder, { role: "retag", commandId: 42, reason: "dead-io-waiter" }, () =>
      withHddIoPermit({ role: "retag", commandId: 42, reason: "dead-io-waiter" }, async () => {
        parentPort.postMessage("entered");
        await new Promise(() => {});
      })).catch((error) => parentPort.postMessage(String(error)));
  `, { eval: true, workerData: { ...ioWorkerData, entry, folder: ioQueuedFolder } });

  try {
    await waitFor(
      () => diskAdmissionSnapshot().waits.some((wait) => wait.kind === "io" && wait.commandId === 42),
      "io permit waiter",
    );
    assert.equal(diskAdmissionSnapshot().ioWaiters, 1);

    await ioWorker.terminate();
    releaseExitedDiskAdmissionOwner(Number(ioWorkerData[DISK_ADMISSION_OWNER_KEY]));

    assert.equal(diskAdmissionSnapshot().ioWaiters, 0);
    assert.equal(diskAdmissionSnapshot().waits.length, 0);

    releaseIoHold();
    await ioHolder;

    const nextPermit = await withAlbumFolder(ioNextFolder, retag(43), () => withHddIoPermit(retag(43), async () => "permit-taken"));
    assert.equal(nextPermit, "permit-taken");
    assert.equal(diskAdmissionSnapshot().ioInUse, 0);
    assert.equal(diskAdmissionSnapshot().ioWaiters, 0);
  } finally {
    await ioWorker.terminate();
    releaseExitedDiskAdmissionOwner(Number(ioWorkerData[DISK_ADMISSION_OWNER_KEY]));
    releaseIoHold();
    await ioHolder.catch(() => {});
    configureHddIoLimit(previous);
  }
});

/** Cross-thread tight loop. Returns how many times the reacquirer entered after
 * the waiter was already queued and before the waiter entered. */
function bargingTurns(
  entry: string,
  holderFolder: string,
  waiterFolder: string,
  holderRole: DiskAdmissionMeta["role"],
  waiterRole: DiskAdmissionMeta["role"],
): Promise<number> {
  const data = diskAdmissionWorkerData();
  const worker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder, withHddIoPermit } = require(workerData.entry);
    const meta = { role: workerData.role, commandId: 41, reason: "reacquire" };
    let releaseHold = () => {};
    const held = new Promise((resolve) => { releaseHold = resolve; });
    let stop = false;
    let turns = 0;
    parentPort.on("message", (message) => {
      if (message === "go") releaseHold();
      if (message === "entered") parentPort.postMessage({ turnsBeforeWaiter: turns });
      if (message === "stop") stop = true;
    });
    withAlbumFolder(workerData.folder, meta, async () => {
      await withHddIoPermit(meta, async () => {
        parentPort.postMessage("held");
        await held;
      });
      while (!stop && turns < 40) {
        await withHddIoPermit(meta, async () => {
          turns += 1;
        });
      }
    }).then(() => parentPort.postMessage("done")).catch((error) => parentPort.postMessage(String(error)));
  `, {
    eval: true,
    workerData: { ...data, entry, folder: holderFolder, role: holderRole },
  });
  const token = Number(data[DISK_ADMISSION_OWNER_KEY]);
  let turnsBeforeWaiter: number | null = null;
  let done = false;
  return new Promise((resolve, reject) => {
    const finish = (error?: Error, turns?: number) => {
      worker.removeAllListeners("message");
      void worker.terminate().finally(() => {
        releaseExitedDiskAdmissionOwner(token);
        if (error) reject(error);
        else resolve(turns ?? 0);
      });
    };
    const timer = setTimeout(() => finish(new Error(`FIFO waiter stalled: ${JSON.stringify(diskAdmissionSnapshot())}`)), 3000);
    worker.on("message", (message: unknown) => {
      if (message === "done") {
        done = true;
      }
      if (message && typeof message === "object" && "turnsBeforeWaiter" in message) {
        turnsBeforeWaiter = Number((message as { turnsBeforeWaiter: number }).turnsBeforeWaiter);
      }
      if (message !== "held") return;
      const waiter = withAlbumFolder(waiterFolder, { role: waiterRole, commandId: 42, reason: "waiter" }, () =>
        withHddIoPermit({ role: waiterRole, commandId: 42, reason: "waiter" }, async () => {
          worker.postMessage("entered");
          await waitFor(() => turnsBeforeWaiter !== null, "turn report");
          worker.postMessage("stop");
        }));
      void waitFor(
        () => diskAdmissionSnapshot().waits.some((wait) => wait.kind === "io" && wait.commandId === 42),
        "fifo waiter",
      ).then(() => {
        worker.postMessage("go");
        return waiter;
      }).then(async () => {
        worker.postMessage("stop");
        await waitFor(() => done, "worker exit");
        clearTimeout(timer);
        finish(undefined, turnsBeforeWaiter ?? 0);
      }).catch((error: unknown) => {
        clearTimeout(timer);
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
  });
}

/** Run `work` from a continuation created inside `section` but run after it settles. */
async function spawnedAfter<T>(section: (spawn: () => void) => Promise<unknown> | unknown, work: () => Promise<T>): Promise<T> {
  let spawned!: Promise<T>;
  await section(() => {
    spawned = new Promise<T>((resolve, reject) => setImmediate(() => { void work().then(resolve, reject); }));
  });
  return spawned;
}

test("work scheduled inside the write gate does not hold it after the gate is released", async () => {
  const result = await spawnedAfter(
    async (spawn) => enterWriteGate(async () => { spawn(); }),
    () => withAlbumFolder("/library/after-gate", importing(11), async () => "imported"),
  );
  assert.equal(result, "imported");
  // A synchronous gate section too.
  const sync = await spawnedAfter(
    (spawn) => enterWriteGate(() => { spawn(); }),
    () => withAlbumFolder("/library/after-sync-gate", importing(12), async () => "imported"),
  );
  assert.equal(sync, "imported");
});

test("the write gate is still held by work that runs inside its section", async () => {
  await enterWriteGate(async () => {
    await delay(1);
    await assert.rejects(withAlbumFolder("/library/inside-gate", importing(13), async () => undefined), /write gate is held/);
    // Nested gate sections stay held until the outer one ends.
    await enterWriteGate(async () => undefined);
    await assert.rejects(withAlbumFolder("/library/inside-gate", importing(13), async () => undefined), /write gate is held/);
  });
});

test("work scheduled inside a folder lock or permit does not inherit them after release", async () => {
  const folder = "/library/leaked-lane";
  // Leaked lanes would let this skip the lock while another holder owns it.
  const blocker = { release: () => {} };
  const leaked = await spawnedAfter(
    async (spawn) => withAlbumFolder(folder, retag(14), async () => { spawn(); }),
    async () => {
      const held = withAlbumFolder(folder, retag(15), () => new Promise<void>((resolve) => { blocker.release = resolve; }));
      await delay(5);
      let entered = false;
      const second = withAlbumFolder(folder, retag(16), async () => { entered = true; });
      await delay(20);
      const enteredWhileHeld = entered;
      blocker.release();
      await held;
      await second;
      return enteredWhileHeld;
    },
  );
  assert.equal(leaked, false, "a flow spawned inside a released folder lock skipped the lock");

  const afterPermit = await spawnedAfter(
    async (spawn) => withAlbumFolder("/library/leaked-permit", retag(17), () => withHddIoPermit(retag(17), async () => { spawn(); })),
    async () => enterWriteGate(() => "gate entered"),
  );
  assert.equal(afterPermit, "gate entered");

  // Released permit inside a still-held folder: the folder lock still counts.
    await withAlbumFolder("/library/permit-then-folder", retag(18), async () => {
      const spawned = await spawnedAfter(
        async (spawn) => withHddIoPermit(retag(18), async () => { spawn(); }),
        async () => {
          assert.equal(enterWriteGate(() => "gate"), "gate");
          await withAlbumFolder("/library/permit-then-folder", retag(18), async () => undefined);
          return withHddIoPermit(retag(18), async () => "permit");
        },
      );
      assert.equal(spawned, "permit");
    });
  });

test("a dead import waiter does not leave a released folder lane stuck in IMPORT_RESERVED", async () => {
  const [folder] = distinctFolders("/library/dead-import-reserved", 1);
  const entry = fileURLToPath(new URL("./disk-admission.ts", import.meta.url));
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const holder = withAlbumFolder(folder, retag(51), () => hold);
  await waitFor(() => diskAdmissionSnapshot().holders.some((h) => h.commandId === 51), "holder lane lock");

  const importWorkerData = diskAdmissionWorkerData();
  const importWorker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { withAlbumFolder } = require(workerData.entry);
    setInterval(() => {}, 1000);
    withAlbumFolder(workerData.folder, { role: "import", commandId: 52, reason: "dead-reserved-import" }, async () => {
      parentPort.postMessage("entered");
      await new Promise(() => {});
    }).catch((error) => parentPort.postMessage(String(error)));
  `, { eval: true, workerData: { ...importWorkerData, entry, folder } });

  try {
    await waitFor(
      () => diskAdmissionSnapshot().waits.some((wait) => wait.kind === "folder" && wait.commandId === 52),
      "folder import waiter",
    );
    // Simulate a lane transitioning to IMPORT_RESERVED while the import waiter is about to die:
    // directly test releaseExitedDiskAdmissionOwner clearing IMPORT_RESERVED when the last import waiter exits.
    const view = new Int32Array(importWorkerData[DISK_ADMISSION_KEY] as SharedArrayBuffer);
    const lane = albumFolderLane(folder);
    const base = 13 + lane * 5;
    await importWorker.terminate();
    // Holder releases before exit cleanup runs, leaving LANE_STATE = IMPORT_RESERVED (-2).
    releaseHold();
    await holder;
    assert.equal(Atomics.load(view, base), -2, "lane should be IMPORT_RESERVED before exited import waiter cleanup");

    releaseExitedDiskAdmissionOwner(Number(importWorkerData[DISK_ADMISSION_OWNER_KEY]));

    const next = await Promise.race([
      withAlbumFolder(folder, retag(53), async () => "retag-acquired"),
      delay(1000).then(() => "timed-out"),
    ]);
    assert.equal(next, "retag-acquired", "non-import waiter must not hang on stale IMPORT_RESERVED lane");
    assert.equal(diskAdmissionSnapshot().holders.length, 0);
  } finally {
    await importWorker.terminate();
    releaseExitedDiskAdmissionOwner(Number(importWorkerData[DISK_ADMISSION_OWNER_KEY]));
    releaseHold();
    await holder.catch(() => {});
  }
});

test("folder locks and HDD I/O permits reject acquisition while a media file lock is held", async () => {
  const folder = "/library/lock-order-media";
  const file = "/library/lock-order-media/01 - Track.flac";
  await withMediaFileLock(file, async () => {
    await assert.rejects(
      withAlbumFolder(folder, retag(61), async () => undefined),
      /media file lock is held/,
    );
  });
  await withAlbumFolder(folder, retag(62), async () => {
    await withMediaFileLocks([file], async () => {
      await assert.rejects(
        withHddIoPermit(retag(62), async () => undefined),
        /media file lock is held/,
      );
    });
  });
});

test("withDiskAdmissionCommand propagates commandId and dead worker FMJ owner claims are cleared on exit", async () => {
  assert.equal(currentDiskAdmissionCommandId(), 0);
  const seen = await withDiskAdmissionCommand(58364, async () => {
    await delay(1);
    return currentDiskAdmissionCommandId();
  });
  assert.equal(seen, 58364);
  assert.equal(currentDiskAdmissionCommandId(), 0);

  claimFileMutationOwner("local-intent-1");
  assert.equal(isFileMutationOwnedByLiveThread("local-intent-1"), true);
  assert.equal(isFileMutationOwnedByLiveThread("local-intent-1", { otherThreadOnly: true }), false);
  releaseFileMutationOwner("local-intent-1");
  assert.equal(isFileMutationOwnedByLiveThread("local-intent-1"), false);

  const data = diskAdmissionWorkerData();
  const entry = fileURLToPath(new URL("./disk-admission.ts", import.meta.url));
  const worker = new Worker(`
    require("tsx/cjs");
    const { parentPort, workerData } = require("node:worker_threads");
    const { claimFileMutationOwner } = require(workerData.entry);
    setInterval(() => {}, 1000);
    claimFileMutationOwner("worker-intent-99");
    parentPort.postMessage("claimed");
  `, { eval: true, workerData: { ...data, entry } });
  try {
    assert.deepEqual(await once(worker, "message"), ["claimed"]);
    assert.equal(isFileMutationOwnedByLiveThread("worker-intent-99"), true);
    assert.equal(isFileMutationOwnedByLiveThread("worker-intent-99", { otherThreadOnly: true }), true);
    await worker.terminate();
    releaseExitedDiskAdmissionOwner(Number(data[DISK_ADMISSION_OWNER_KEY]));
    assert.equal(isFileMutationOwnedByLiveThread("worker-intent-99"), false);
  } finally {
    await worker.terminate();
    releaseExitedDiskAdmissionOwner(Number(data[DISK_ADMISSION_OWNER_KEY]));
  }
});

test("effectiveIoLimit scales 1 -> 4 on fast media ops, drops to 1 on slow op (>750ms) or waiter, and honors explicit DISCOGENIUS_HDD_IO_LIMIT", async () => {
  const previousEnv = process.env.DISCOGENIUS_HDD_IO_LIMIT;
  const actualNow = Date.now;
  let now = 2_000_000_000_000;
  Date.now = () => now;
  delete process.env.DISCOGENIUS_HDD_IO_LIMIT;
  resetMediaIoTelemetryForTests();

  const [folderA, folderB] = distinctFolders("/library/adaptive-io", 2);
  try {
    // Cold start must stay safe at 1.
    assert.equal(effectiveIoLimit(), 1);
    assert.equal(mediaIoLatencyEwmaMs(), 0);
    assert.equal(mediaIoWaiters(), 0);

    // Fast ops (< 150ms) with 0 waiters ramp 1 -> 2 -> 3 -> 4 and cap at 4.
    for (const expectedLimit of [2, 3, 4, 4]) {
      await withAlbumFolder(folderA, retag(70), () => withHddIoPermit(retag(70), async () => {
        now += 20;
      }));
      assert.equal(effectiveIoLimit(), expectedLimit);
      assert.equal(mediaIoLatencyEwmaMs(), 20);
    }
    assert.equal(effectiveIoLimit(2), 2, "maxCap parameter bounds adaptive scaling");

    // Any single slow op (> 750ms) immediately drops effectiveIoLimit back to 1.
    await withAlbumFolder(folderA, retag(71), () => withHddIoPermit(retag(71), async () => {
      now += 800;
    }));
    assert.equal(effectiveIoLimit(), 1);
    assert.ok(mediaIoLatencyEwmaMs() > 150, `expected EWMA > 150ms after 800ms spike, got ${mediaIoLatencyEwmaMs()}`);

    // Explicit DISCOGENIUS_HDD_IO_LIMIT overrides adaptive mode as a fixed cap.
    process.env.DISCOGENIUS_HDD_IO_LIMIT = "2";
    assert.equal(effectiveIoLimit(), 2);
    await withAlbumFolder(folderA, retag(72), () => withHddIoPermit(retag(72), async () => {
      now += 10;
    }));
    assert.equal(effectiveIoLimit(), 2, "explicit env override must not auto-scale");
    process.env.DISCOGENIUS_HDD_IO_LIMIT = "6";
    assert.equal(effectiveIoLimit(), 6, "explicit env override may exceed adaptive cap of 4");

    // Removing explicit env returns to adaptive mode and drops to 1 when a waiter queues.
    delete process.env.DISCOGENIUS_HDD_IO_LIMIT;
    resetMediaIoTelemetryForTests();
    for (let i = 0; i < 3; i += 1) {
      await withAlbumFolder(folderA, retag(73), () => withHddIoPermit(retag(73), async () => {
        now += 10;
      }));
    }
    assert.equal(effectiveIoLimit(), 4);

    // Fill all 4 permits on distinct folders, then queue a 5th waiter to trigger IO_WAITERS > 0.
    const [f1, f2, f3, f4, f5] = distinctFolders("/library/adaptive-waiter", 5);
    let releaseHolders!: () => void;
    const hold = new Promise<void>((resolve) => { releaseHolders = resolve; });
    Date.now = actualNow;
    const holders = [f1, f2, f3, f4].map((folder, idx) =>
      withAlbumFolder(folder, retag(80 + idx), () => withHddIoPermit(retag(80 + idx), () => hold)),
    );
    await waitFor(() => diskAdmissionSnapshot().ioInUse === 4, "all 4 adaptive permits in use");
    const waiter = withAlbumFolder(f5, retag(85), () => withHddIoPermit(retag(85), async () => "admitted"));
    await waitFor(() => mediaIoWaiters() > 0, "5th caller waiting on IO permit");
    assert.equal(effectiveIoLimit(), 1, "active IO waiters must drop effectiveIoLimit to 1 immediately");
    releaseHolders();
    assert.equal(await waiter, "admitted");
    await Promise.all(holders);
    assert.equal(mediaIoWaiters(), 0);
    assert.equal(folderB.length > 0, true);
  } finally {
    Date.now = actualNow;
    if (previousEnv === undefined) delete process.env.DISCOGENIUS_HDD_IO_LIMIT;
    else process.env.DISCOGENIUS_HDD_IO_LIMIT = previousEnv;
    resetMediaIoTelemetryForTests();
  }
});
