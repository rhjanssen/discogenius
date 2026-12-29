import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { measureStorageUsage } from "./storage-usage.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-storage-usage-"));
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test("measureStorageUsage reports database, WAL, backups, partials, artwork originals and proxies separately", async () => {
  const dbPath = path.join(tempDir, "discogenius.db");
  const backupsDir = path.join(tempDir, "Backups");
  const mediaCoverDir = path.join(tempDir, "media-cover");
  const libraryDir = path.join(tempDir, "library");

  fs.mkdirSync(path.join(mediaCoverDir, "Albums", "rg-1"), { recursive: true });
  fs.mkdirSync(path.join(mediaCoverDir, "Videos", "v-1"), { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });
  fs.mkdirSync(libraryDir, { recursive: true });

  fs.writeFileSync(dbPath, Buffer.alloc(1000));
  fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(250));
  fs.writeFileSync(`${dbPath}-shm`, Buffer.alloc(50));

  fs.writeFileSync(path.join(backupsDir, "discogenius_backup_2026-12-20.db"), Buffer.alloc(400));
  fs.writeFileSync(path.join(backupsDir, "discogenius_backup_2026-12-21.db"), Buffer.alloc(600));
  fs.writeFileSync(path.join(backupsDir, "discogenius_backup_stale.db.partial"), Buffer.alloc(120));
  fs.writeFileSync(path.join(backupsDir, "restore.json"), Buffer.alloc(30));

  fs.writeFileSync(path.join(mediaCoverDir, "Albums", "rg-1", "cover.jpg"), Buffer.alloc(500));
  fs.writeFileSync(path.join(mediaCoverDir, "Albums", "rg-1", "cover-500.jpg"), Buffer.alloc(150));
  fs.writeFileSync(path.join(mediaCoverDir, "Albums", "rg-1", "cover-250.jpg"), Buffer.alloc(75));
  fs.writeFileSync(path.join(mediaCoverDir, "Videos", "v-1", "poster.png"), Buffer.alloc(300));
  fs.writeFileSync(path.join(mediaCoverDir, "Videos", "v-1", "poster-250.jpg"), Buffer.alloc(60));
  fs.writeFileSync(path.join(mediaCoverDir, "Albums", "rg-1", "meta.json"), Buffer.alloc(20));

  // Archival library cover must never be counted in media-cover cache totals.
  fs.writeFileSync(path.join(libraryDir, "cover.jpg"), Buffer.alloc(9999));

  const usage = await measureStorageUsage({ dbPath, backupsDir, mediaCoverDir });
  assert.equal(usage.truncated, false);
  assert.deepEqual(usage.database, {
    bytes: 1000,
    walBytes: 250,
    shmBytes: 50,
    totalBytes: 1300,
  });
  assert.deepEqual(usage.backups, {
    count: 2,
    bytes: 1000,
    partialCount: 1,
    partialBytes: 120,
  });
  assert.deepEqual(usage.artwork, {
    originals: { files: 2, bytes: 800 },
    proxies: { files: 3, bytes: 285 },
    other: { files: 1, bytes: 20 },
    totalBytes: 1105,
  });
});

test("measureStorageUsage handles missing directories and marks truncated scans", async () => {
  const missing = path.join(tempDir, "does-not-exist");
  const empty = await measureStorageUsage({
    dbPath: path.join(missing, "discogenius.db"),
    backupsDir: path.join(missing, "Backups"),
    mediaCoverDir: path.join(missing, "media-cover"),
  });
  assert.equal(empty.truncated, false);
  assert.equal(empty.database.totalBytes, 0);
  assert.equal(empty.backups.count, 0);
  assert.equal(empty.artwork.totalBytes, 0);

  const manyDir = path.join(tempDir, "many-covers");
  fs.mkdirSync(manyDir, { recursive: true });
  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(path.join(manyDir, `cover${i}-250.jpg`), Buffer.alloc(10));
  }
  const truncated = await measureStorageUsage({
    dbPath: path.join(missing, "discogenius.db"),
    backupsDir: path.join(missing, "Backups"),
    mediaCoverDir: manyDir,
    maxEntries: 2,
  });
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.artwork.proxies.files < 6);
});
