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

test("pages of an artist nobody follows are read without a write", async () => {
  const artistMbid = "72c090b6-a68d-4bd2-b2fd-3a6a1f0f3f3e";
  const albumMbid = "a0000000-0000-4000-8000-000000000001";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'John Cale')").run(artistMbid);
  db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, primary_type) VALUES (?, ?, 'Paris 1919', 'Album')")
    .run(albumMbid, artistMbid);

  const page = await runRead("artistPage", artistMbid);
  const album = await runRead("albumPage", albumMbid);

  assert.equal(page.artist.name, "John Cale");
  assert.equal(album?.album.title, "Paris 1919");
});

test("a read that fails rejects its own caller only", async () => {
  await assert.rejects(runRead("albumPage", { toString: () => "x" } as never));
  assert.equal((await runRead("libraryStats")).artists.monitored, 1);
});
