import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("recycle-bin");
const music = path.join(tempDir, "music");
const today = new Date().toISOString().slice(0, 10);
const DAY_MS = 24 * 60 * 60 * 1000;

let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let config: typeof import("../config/config.js");
let bin: typeof import("./recycle-bin.js");

function keepFor(days: number, binPath = ""): void {
  const current = config.readConfig();
  config.writeConfig({
    ...current,
    path: { ...current.path, music_path: music, spatial_path: path.join(tempDir, "spatial"), video_path: path.join(tempDir, "video") },
    monitoring: { ...current.monitoring, recycle_bin_days: days, recycle_bin_path: binPath },
  });
}

function write(...parts: string[]): string {
  const file = path.join(music, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, parts.join("/"));
  return file;
}

function recycled(...parts: string[]): string {
  return path.join(music, bin.RECYCLE_BIN_DIR_NAME, ...parts);
}

before(async () => {
  database = await openActiveSchemaDb();
  config = await import("../config/config.js");
  bin = await import("./recycle-bin.js");
});
beforeEach(() => fs.rmSync(music, { recursive: true, force: true }));
after(() => closeActiveSchemaDb(database.dbModule, tempDir));

test("without a retention a removed file is gone", () => {
  keepFor(0);
  const file = write("Artist", "Album", "01.flac");

  bin.removeLibraryFile(file);

  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(recycled()), false);
});

test("a removed file keeps its folders in the bin, and a second one its own name", () => {
  keepFor(7);
  bin.removeLibraryFile(write("Artist", "Album", "01.flac"));
  bin.removeLibraryFile(write("Artist", "Album", "01.flac"));

  assert.equal(fs.existsSync(path.join(music, "Artist", "Album", "01.flac")), false);
  assert.deepEqual(fs.readdirSync(recycled(today, "Artist", "Album")).sort(), ["01.flac", "01_2.flac"]);
  assert.equal(fs.readFileSync(recycled(today, "Artist", "Album", "01.flac"), "utf8"), "Artist/Album/01.flac");
});

test("a file that cannot be moved to the bin stays where it is", () => {
  keepFor(7);
  const file = write("Artist", "Album", "01.flac");
  write(bin.RECYCLE_BIN_DIR_NAME);

  assert.throws(() => bin.removeLibraryFile(file));

  assert.equal(fs.existsSync(file), true);
});

test("a path that cannot be read is an error, not a file that is already gone", () => {
  keepFor(0);
  const loop = path.join(tempDir, "loop");
  fs.symlinkSync(loop, loop);

  assert.throws(() => bin.removeLibraryFile(path.join(loop, "01.flac")));
});

test("a file reached through a link to the library goes to the bin too", () => {
  keepFor(7);
  write("Artist", "Album", "01.flac");
  const link = path.join(tempDir, "link");
  fs.symlinkSync(music, link, "junction");

  bin.removeLibraryFile(path.join(link, "Artist", "Album", "01.flac"));

  assert.deepEqual(fs.readdirSync(recycled(today, "Artist", "Album")), ["01.flac"]);
});

test("a bin that cannot be read does not stop the other libraries from being emptied", async () => {
  keepFor(7);
  write(bin.RECYCLE_BIN_DIR_NAME);
  const old = path.join(tempDir, "spatial", bin.RECYCLE_BIN_DIR_NAME, "2026-01-01");
  fs.mkdirSync(old, { recursive: true });

  assert.equal(await bin.emptyExpiredRecycleBins(Date.parse("2026-02-01")), 1);
  assert.equal(fs.existsSync(old), false);
});

test("the bin drops days past the retention and nothing else", async () => {
  keepFor(7);
  write(bin.RECYCLE_BIN_DIR_NAME, "2026-01-01", "old.flac");
  write(bin.RECYCLE_BIN_DIR_NAME, "2026-01-02", "kept.flac");
  write(bin.RECYCLE_BIN_DIR_NAME, "my-own-folder", "note.txt");

  assert.equal(await bin.emptyExpiredRecycleBins(Date.parse("2026-01-02") + 7 * DAY_MS), 1);
  assert.deepEqual(fs.readdirSync(recycled()).sort(), ["2026-01-02", "my-own-folder"]);

  keepFor(0);
  assert.equal(await bin.emptyExpiredRecycleBins(Date.parse("2026-01-02")), 1);
  assert.deepEqual(fs.readdirSync(recycled()), ["my-own-folder"]);
});

test("a configured recycle bin path receives files by library key and expires alongside default bins", async () => {
  const customBin = path.join(tempDir, "custom-recycle");
  const spatial = path.join(tempDir, "spatial");
  try {
    keepFor(7, customBin);
    const musicFile = write("Artist", "Album", "01.flac");
    const spatialFile = path.join(spatial, "Artist", "Album", "01.flac");
    fs.mkdirSync(path.dirname(spatialFile), { recursive: true });
    fs.writeFileSync(spatialFile, "spatial/01");

    bin.removeLibraryFile(musicFile);
    bin.removeLibraryFile(spatialFile);
    bin.removeLibraryFile(write("Artist", "Album", "01.flac"));

    assert.equal(fs.existsSync(musicFile), false);
    assert.equal(fs.existsSync(spatialFile), false);
    assert.deepEqual(fs.readdirSync(path.join(customBin, today, "music", "Artist", "Album")).sort(), ["01.flac", "01_2.flac"]);
    assert.deepEqual(fs.readdirSync(path.join(customBin, today, "spatial", "Artist", "Album")), ["01.flac"]);
    assert.equal(fs.readFileSync(path.join(customBin, today, "spatial", "Artist", "Album", "01.flac"), "utf8"), "spatial/01");
    assert.equal(fs.existsSync(recycled()), false);

    // Retention 0 deletes immediately even when a custom path is configured.
    keepFor(0, customBin);
    const immediate = write("Artist", "Album", "02.flac");
    bin.removeLibraryFile(immediate);
    assert.equal(fs.existsSync(immediate), false);
    assert.equal(fs.existsSync(path.join(customBin, today, "music", "Artist", "Album", "02.flac")), false);

    // Both default per-library and custom bins are emptied when expired.
    keepFor(7, customBin);
    write(bin.RECYCLE_BIN_DIR_NAME, "2026-01-01", "old-default.flac");
    const oldCustom = path.join(customBin, "2026-01-01", "old-custom.flac");
    const keptCustom = path.join(customBin, "2026-01-02", "kept-custom.flac");
    fs.mkdirSync(path.dirname(oldCustom), { recursive: true });
    fs.mkdirSync(path.dirname(keptCustom), { recursive: true });
    fs.writeFileSync(oldCustom, "old");
    fs.writeFileSync(keptCustom, "kept");

    assert.equal(await bin.emptyExpiredRecycleBins(Date.parse("2026-01-02") + 7 * DAY_MS), 2);
    assert.equal(fs.existsSync(recycled("2026-01-01")), false);
    assert.equal(fs.existsSync(path.join(customBin, "2026-01-01")), false);
    assert.equal(fs.existsSync(keptCustom), true);
  } finally {
    fs.rmSync(customBin, { recursive: true, force: true });
    fs.rmSync(spatial, { recursive: true, force: true });
  }
});

test("creating or using default and custom recycle bins writes .ignore and .plexignore idempotently without counting them in purge", async () => {
  const customBin = path.join(tempDir, "custom-ignore-bin");
  try {
    keepFor(7);
    bin.removeLibraryFile(write("Artist", "Album", "01.flac"));
    assert.equal(fs.readFileSync(recycled(".ignore"), "utf8"), "");
    assert.equal(fs.readFileSync(recycled(".plexignore"), "utf8"), "*\n");

    // Pre-existing marker content is preserved (idempotent, never fails or overwrites).
    fs.writeFileSync(recycled(".plexignore"), "*.flac\n");
    bin.removeLibraryFile(write("Artist", "Album", "02.flac"));
    assert.equal(fs.readFileSync(recycled(".ignore"), "utf8"), "");
    assert.equal(fs.readFileSync(recycled(".plexignore"), "utf8"), "*.flac\n");

    // Purge with retention 0 does not delete or count marker files.
    keepFor(0);
    assert.equal(await bin.emptyExpiredRecycleBins(Date.now() + 30 * DAY_MS), 1);
    assert.equal(fs.existsSync(recycled(".ignore")), true);
    assert.equal(fs.existsSync(recycled(".plexignore")), true);

    // Custom recycle bin gets the same marker files.
    keepFor(7, customBin);
    bin.removeLibraryFile(write("Artist", "Album", "03.flac"));
    assert.equal(fs.readFileSync(path.join(customBin, ".ignore"), "utf8"), "");
    assert.equal(fs.readFileSync(path.join(customBin, ".plexignore"), "utf8"), "*\n");
    assert.equal(bin.isRecycleBinPath(recycled(today, "Artist", "Album", "01.flac")), true);
    assert.equal(bin.isRecycleBinPath(path.join(customBin, today, "music", "Artist", "Album", "03.flac")), true);
    assert.equal(bin.isRecycleBinPath(path.join(music, "Artist", "Album", "04.flac")), false);
  } finally {
    fs.rmSync(customBin, { recursive: true, force: true });
  }
});
