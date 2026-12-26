import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-status-wl-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.status-wl.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let mutexModule: typeof import("../database/sqlite-write-mutex.js");
let server: Server;
let baseUrl: string;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();
  mutexModule = await import("../database/sqlite-write-mutex.js");

  const systemStatusRouter = (await import("./system-status.js")).default;
  const app = express();
  app.use("/system/status", systemStatusRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("status caps sqliteWriteLock.byLabel to top 25 by totalHoldMs unless verbose=1", async () => {
  mutexModule.resetSqliteWriteMutexStatsForTests();
  for (let i = 1; i <= 30; i += 1) {
    mutexModule.withSqliteWriteMutexSync(() => {
      if (i >= 28) {
        const until = Date.now() + 3;
        while (Date.now() < until) { /* keep hold time measurable */ }
      }
    }, `wave5b-label-${String(i).padStart(2, "0")}`);
  }
  const full = mutexModule.sqliteWriteMutexDiagnostics();
  assert.ok(full.byLabel.length >= 30, `expected at least 30 labels, got ${full.byLabel.length}`);

  const compactRes = await fetch(`${baseUrl}/system/status`);
  assert.equal(compactRes.status, 200);
  const compact = await compactRes.json() as any;
  const compactLock = compact.runtime.commands.sqliteWriteLock;
  assert.equal(compactLock.byLabel.length, 25);
  assert.equal(compactLock.grants, full.grants);
  assert.equal(compactLock.totalHoldMs, full.totalHoldMs);
  for (let i = 1; i < compactLock.byLabel.length; i += 1) {
    assert.ok(compactLock.byLabel[i - 1].totalHoldMs >= compactLock.byLabel[i].totalHoldMs);
  }
  const topLabelSet = new Set(compactLock.byLabel.map((entry: any) => entry.label));
  for (const label of ["wave5b-label-28", "wave5b-label-29", "wave5b-label-30"]) {
    assert.ok(topLabelSet.has(label), `expected ${label} to stay in top 25`);
  }

  const verboseRes = await fetch(`${baseUrl}/system/status?verbose=1`);
  assert.equal(verboseRes.status, 200);
  const verbose = await verboseRes.json() as any;
  const verboseLock = verbose.runtime.commands.sqliteWriteLock;
  assert.equal(verboseLock.byLabel.length, full.byLabel.length);
  assert.equal(verboseLock.grants, full.grants);
  assert.equal(verboseLock.totalHoldMs, full.totalHoldMs);
});
