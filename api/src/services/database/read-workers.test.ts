import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-read-workers-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

const { db, initDatabase, closeDatabase } = await import("../../database.js");
const { runRead, startReadWorkers, stopReadWorkers } = await import("./read-workers.js");

before(() => {
  initDatabase();
  startReadWorkers();
});

after(() => {
  stopReadWorkers();
  closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("a read worker sees what this thread committed and leaves the event loop free", async () => {
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('read-worker-artist', 'Bastille')").run();
  db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id)
    SELECT (SELECT MIN(id) FROM Libraries), id FROM ArtistMetadata WHERE mbid = 'read-worker-artist'
  `).run();

  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 1);
  const [artists, stats] = await Promise.all([runRead("artists", { limit: 50, offset: 0 }), runRead("libraryStats")]);
  clearInterval(timer);

  assert.deepEqual(artists.items.map((artist) => artist.name), ["Bastille"]);
  assert.equal(stats.artists.monitored, 1);
  assert.ok(ticks > 0);
});

test("a read that fails rejects its own caller only", async () => {
  await assert.rejects(runRead("albumPage", { toString: () => "x" } as never));
  assert.equal((await runRead("libraryStats")).artists.monitored, 1);
});
