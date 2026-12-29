import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";
import type { BackupsContract } from "../contracts/backups.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-backup-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.backup-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let server: Server;
let baseUrl: string;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();

  const systemStatusRouter = (await import("./system-status.js")).default;
  const app = express();
  app.use(express.json());
  app.use("/system/status", systemStatusRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test server did not bind a TCP port");
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("backup routes queue, list, download, and delete a database backup", async () => {
  const emptyList = await fetch(`${baseUrl}/system/status/backups`);
  assert.equal(emptyList.status, 200);
  assert.deepEqual(await emptyList.json(), {
    backups: [],
    folder: path.join(tempDir, "Backups"),
    kept: 3,
    retentionDays: 30,
    running: false,
    restore: null,
  });

  const create = await fetch(`${baseUrl}/system/status/backups`, { method: "POST" });
  assert.equal(create.status, 202);
  const { commandId } = await create.json() as { commandId: number };
  const { CommandQueueManager } = await import("../services/commands/command-queue-manager.js");
  assert.equal(CommandQueueManager.get(commandId)?.name, "BackupDatabase");

  const { backupDatabase } = await import("../services/database/database-backup.js");
  const fileName = path.basename((await backupDatabase()).backupPath);

  const list = await fetch(`${baseUrl}/system/status/backups`);
  assert.equal(list.status, 200);
  const { backups, running } = await list.json() as BackupsContract;
  assert.equal(running, true);
  assert.equal(backups.length, 1);
  assert.equal(backups[0]?.name, fileName);
  assert.ok((backups[0]?.size ?? 0) > 0);
  assert.ok(Number.isFinite(Date.parse(backups[0]?.time ?? "")));

  const download = await fetch(
    `${baseUrl}/system/status/backups/${encodeURIComponent(fileName)}/download`,
  );
  assert.equal(download.status, 200);
  assert.ok((await download.arrayBuffer()).byteLength > 0);

  const restoreOf = async () => (await (await fetch(`${baseUrl}/system/status/backups`)).json() as BackupsContract).restore;
  const ask = () => fetch(`${baseUrl}/system/status/backups/${fileName}/restore`, { method: "POST" });
  assert.equal((await ask()).status, 200);
  assert.deepEqual(await restoreOf(), { name: fileName, error: null });
  await fetch(`${baseUrl}/system/status/backups/restore`, { method: "DELETE" });
  assert.equal(await restoreOf(), null);
  await ask();

  const remove = await fetch(
    `${baseUrl}/system/status/backups/${encodeURIComponent(fileName)}`,
    { method: "DELETE" },
  );
  assert.equal(remove.status, 200);
  assert.deepEqual(await remove.json(), { success: true });
  assert.equal(fs.existsSync(path.join(tempDir, "Backups", fileName)), false);
  assert.equal(await restoreOf(), null, "a deleted backup is not put back");
});

test("backup download and delete reject unrelated files", async () => {
  const backupsDir = path.join(tempDir, "Backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const unrelatedFile = path.join(backupsDir, "provider-token.json");
  fs.writeFileSync(unrelatedFile, "keep me");

  const download = await fetch(
    `${baseUrl}/system/status/backups/${encodeURIComponent("provider-token.json")}/download`,
  );
  assert.equal(download.status, 404);

  const remove = await fetch(
    `${baseUrl}/system/status/backups/${encodeURIComponent("provider-token.json")}`,
    { method: "DELETE" },
  );
  assert.equal(remove.status, 404);
  assert.equal(fs.readFileSync(unrelatedFile, "utf8"), "keep me");
});

test("backup param resolves missing, invalid, and directory names as 404 without sync fs calls", async (t) => {
  const backupsDir = path.join(tempDir, "Backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const dirLikeBackup = path.join(backupsDir, "discogenius_backup_dir.db");
  fs.mkdirSync(dirLikeBackup, { recursive: true });

  const syncCalls: string[] = [];
  for (const method of ["existsSync", "statSync", "lstatSync", "readdirSync"] as const) {
    const orig = (fs[method] as (...args: unknown[]) => unknown).bind(fs);
    t.mock.method(fs, method, (...args: unknown[]) => {
      syncCalls.push(`${method}(${String(args[0])})`);
      return orig(...args);
    });
  }

  for (const name of [
    "discogenius_backup_missing.db",
    "invalid-name.db",
    "discogenius_backup_dir.db",
  ]) {
    const download = await fetch(`${baseUrl}/system/status/backups/${encodeURIComponent(name)}/download`);
    assert.equal(download.status, 404, `download ${name} should be 404`);
    const restore = await fetch(`${baseUrl}/system/status/backups/${encodeURIComponent(name)}/restore`, { method: "POST" });
    assert.equal(restore.status, 404, `restore ${name} should be 404`);
    const remove = await fetch(`${baseUrl}/system/status/backups/${encodeURIComponent(name)}`, { method: "DELETE" });
    assert.equal(remove.status, 404, `delete ${name} should be 404`);
  }

  assert.deepEqual(syncCalls, [], `backup param route must not call fs.*Sync; got: ${syncCalls.join(", ")}`);
  t.mock.restoreAll();
  fs.rmSync(dirLikeBackup, { recursive: true, force: true });
});

test("GET /system/status includes current app version (#171)", async () => {
  const response = await fetch(`${baseUrl}/system/status`);
  assert.equal(response.status, 200);
  const body = await response.json() as { version?: string; status?: string };
  assert.match(String(body.version || ""), /^\d+\.\d+\.\d+/);
  assert.ok(body.status);
});

test("GET /system/status/storage returns async storage breakdown and honors refresh", async () => {
  const first = await fetch(`${baseUrl}/system/status/storage`);
  assert.equal(first.status, 200);
  const firstBody = await first.json() as {
    measuredAt: string;
    truncated: boolean;
    database: { totalBytes: number; bytes: number; walBytes: number };
    backups: { count: number; bytes: number; partialCount: number; partialBytes: number };
    artwork: { originals: { files: number; bytes: number }; proxies: { files: number; bytes: number } };
  };
  assert.ok(firstBody.database.totalBytes > 0);
  assert.equal(firstBody.truncated, false);
  assert.equal(typeof firstBody.backups.count, "number");
  assert.equal(typeof firstBody.artwork.originals.bytes, "number");
  assert.equal(typeof firstBody.artwork.proxies.bytes, "number");

  const coverDir = path.join(tempDir, "media-cover", "Albums", "rg-test");
  fs.mkdirSync(coverDir, { recursive: true });
  fs.writeFileSync(path.join(coverDir, "cover.jpg"), Buffer.alloc(128));
  fs.writeFileSync(path.join(coverDir, "cover-250.jpg"), Buffer.alloc(64));

  const refreshed = await fetch(`${baseUrl}/system/status/storage?refresh=1`);
  assert.equal(refreshed.status, 200);
  const refreshedBody = await refreshed.json() as typeof firstBody;
  assert.equal(refreshedBody.artwork.originals.files, 1);
  assert.equal(refreshedBody.artwork.originals.bytes, 128);
  assert.equal(refreshedBody.artwork.proxies.files, 1);
  assert.equal(refreshedBody.artwork.proxies.bytes, 64);
});
