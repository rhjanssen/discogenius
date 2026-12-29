import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";
import Database from "better-sqlite3";

import { prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("database-restore");
const dbModule = await import("../../database.js");
const { DB_PATH } = await import("../config/bootstrap.js");
const { BACKUPS_DIR, listBackupsAsync } = await import("./backup-files.js");
const { RETAINED_BACKUPS, backupDatabase } = await import("./database-backup.js");
const { cancelRestore, getRestoreRequest, requestRestore, startedFromBackup } = await import("./database-restore.js");
const { db } = dbModule;

dbModule.initDatabase();
afterEach(() => cancelRestore());
after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const artists = () => db.prepare("SELECT name FROM ArtistMetadata ORDER BY id").pluck().all();
const addArtist = (name: string) => db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(name, name);
const restart = () => {
  dbModule.closeDatabase();
  dbModule.initDatabase();
};

test("a start puts the backup back, without its unfinished work, and keeps the database it replaces", async () => {
  addArtist("Bastille");
  db.prepare("INSERT INTO commands (name, status, payload) VALUES ('RefreshArtist', 'started', '{}'), ('RefreshArtist', 'completed', '{}')").run();
  db.prepare("INSERT INTO DownloadQueue (ref_key, media_kind, command_name, queue_order) VALUES ('old', 'album', 'DownloadAlbum', 1)").run();
  const columns = (db.pragma("table_info(FileMutationJournal)") as Array<{ name: string; notnull: number; dflt_value: unknown }>)
    .filter((column) => column.name === "id" || (column.notnull && column.dflt_value == null));
  db.prepare(`INSERT OR IGNORE INTO FileMutationJournal (${columns.map(({ name }) => name).join()}) VALUES (${columns.map(() => "?").join()})`)
    .run(...columns.map(() => "1"));
  db.prepare(`INSERT INTO ArtworkCacheRetirement (command_id, source_path, file_identity, source_snapshot, byte_size, phase)
    SELECT id, 'cover.jpg', '1', '{}', 1, 'prepared' FROM commands WHERE status = 'started'`).run();
  const { backupPath } = await backupDatabase();
  addArtist("Bakermat");

  restart();
  assert.equal(startedFromBackup(), false, "nothing was asked");
  requestRestore(backupPath);
  assert.deepEqual(artists(), ["Bastille", "Bakermat"], "the running app keeps its database");
  restart();
  assert.equal(startedFromBackup(), true);

  assert.deepEqual(artists(), ["Bastille"]);
  assert.deepEqual(db.prepare("SELECT status FROM commands WHERE name = 'RefreshArtist'").pluck().all(), ["completed"]);
  assert.equal(db.prepare("SELECT (SELECT COUNT(*) FROM DownloadQueue) + (SELECT COUNT(*) FROM FileMutationJournal) + (SELECT COUNT(*) FROM ArtworkCacheRetirement)").pluck().get(), 0);
  assert.equal(getRestoreRequest(), null);
  addArtist("New");
  restart();
  assert.deepEqual(artists(), ["Bastille", "New"], "it happens once");

  const replaced = (await listBackupsAsync()).find(({ name }) => name !== path.basename(backupPath))!;
  assert.equal(fs.existsSync(path.join(BACKUPS_DIR, `${replaced.name}-wal`)), false);
  requestRestore(path.join(BACKUPS_DIR, replaced.name));
  restart();
  assert.deepEqual(artists(), ["Bastille", "Bakermat"], "a restore can be undone");
});

test("when it fails the app keeps its database and says why", async () => {
  const before = artists();
  const { backupPath } = await backupDatabase();
  requestRestore(backupPath);
  fs.rmSync(backupPath);
  restart();
  assert.deepEqual(artists(), before);
  assert.deepEqual(getRestoreRequest(), { name: path.basename(backupPath), error: "The backup is no longer there" });
  assert.deepEqual(fs.readdirSync(path.dirname(DB_PATH)).filter((name) => name.includes("restoring")), []);
});

test("the database returns when the backup cannot take its place", async () => {
  const before = artists();
  const { backupPath } = await backupDatabase();
  const kept = (await listBackupsAsync()).length;
  requestRestore(backupPath);
  const rename = fs.renameSync;
  const failing = mock.method(fs, "renameSync", (from: string, to: string) => {
    if (from.endsWith(".restoring")) throw new Error("disk error");
    rename(from, to);
  });
  restart();
  failing.mock.restore();
  assert.deepEqual(artists(), before);
  assert.equal((await listBackupsAsync()).length, kept);
  assert.equal(getRestoreRequest()?.error, "disk error");
});

test("a new backup leaves the one that is about to be restored", async () => {
  const oldest = path.join(BACKUPS_DIR, "discogenius_backup_2000-01-01.db");
  fs.copyFileSync((await backupDatabase()).backupPath, oldest);
  requestRestore(oldest);
  for (let count = (await listBackupsAsync()).length; count <= RETAINED_BACKUPS; count += 1) await backupDatabase();
  assert.ok(fs.existsSync(oldest));
  cancelRestore();
  await backupDatabase();
  assert.equal(fs.existsSync(oldest), false);
});

test("a damaged database can be replaced", async () => {
  const before = artists();
  const { backupPath } = await backupDatabase();
  requestRestore(backupPath);
  dbModule.closeDatabase();
  fs.writeFileSync(DB_PATH, "not a database");
  dbModule.initDatabase();
  assert.deepEqual(artists(), before);
});

test("a backup of another database version is refused", () => {
  const other = path.join(BACKUPS_DIR, "discogenius_backup_other.db");
  const old = new Database(other);
  old.pragma("user_version = 12");
  old.close();
  assert.throws(() => requestRestore(other), /database version 12/);
  assert.equal(getRestoreRequest(), null);
});
