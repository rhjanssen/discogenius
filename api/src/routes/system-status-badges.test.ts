import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-badges-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.badges-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let server: Server;
let baseUrl: string;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();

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

test("nav badges report the unmapped file count and the overall health", async () => {
  const insert = dbModule.db.prepare(`
    INSERT INTO UnmappedFiles (file_path, relative_path, library_root, filename, extension)
    VALUES (?, ?, 'music', ?, 'flac')
  `);
  insert.run("/music/a/01.flac", "a/01.flac", "01.flac");
  insert.run("/music/a/02.flac", "a/02.flac", "02.flac");

  const response = await fetch(`${baseUrl}/system/status/badges`);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["health", "unmappedFiles"]);
  assert.equal(body.unmappedFiles, 2);
  assert.ok(["healthy", "degraded", "unhealthy"].includes(String(body.health)));
});
