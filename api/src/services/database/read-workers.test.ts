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
  assert.equal((await runRead("artist", artistMbid))?.name, "John Cale");
  assert.deepEqual((await runRead("artistAlbums", artistMbid)).map((item) => item.title), ["Paris 1919"]);
  assert.equal((await runRead("album", albumMbid))?.title, "Paris 1919");
  assert.deepEqual(await runRead("albumTracks", albumMbid), []);
  assert.deepEqual((await runRead("albumAvailability", albumMbid)).releases, []);
  await assert.rejects(runRead("albumAvailability", "no-such-album"), /^Error: Unknown release group/);
});

test("the status of the queue does not wait for pages", async () => {
  await runRead("queueCounts");
  await runRead("health");
  const finished: string[] = [];
  const pages = Array.from({ length: 1200 }, (_, offset) => runRead("artists", { limit: 50, offset }).then(() => { finished.push("page"); }));
  await Promise.all([
    runRead("queueCounts").then(() => { finished.push("status"); }),
    runRead("health").then(() => { finished.push("health"); }),
  ]);
  await Promise.all(pages);
  // In line with the pages it would be answered last. A busy machine may still run its thread late.
  assert.ok(finished.indexOf("status") < 1100, `status after ${finished.indexOf("status")} of 1200 pages`);
  assert.ok(finished.indexOf("health") < 1100, `health after ${finished.indexOf("health")} of 1200 pages`);
});

test("heavy reads do not head-of-line block interactive pages or status reads", async () => {
  await runRead("derivativeMatches", "nobody");
  const finished: string[] = [];
  const heavy = Array.from({ length: 300 }, (_, index) =>
    runRead("derivativeMatches", `nobody-${index}`).then(() => { finished.push("heavy"); }));
  await Promise.all([
    runRead("artists", { limit: 25, offset: 0 }).then(() => { finished.push("page"); }),
    runRead("queueCounts").then(() => { finished.push("status"); }),
  ]);
  await Promise.all(heavy);
  assert.ok(finished.indexOf("page") < 250, `page after ${finished.indexOf("page")} of 300 heavy reads`);
  assert.ok(finished.indexOf("status") < 250, `status after ${finished.indexOf("status")} of 300 heavy reads`);
});

test("liveCommands runs on a read worker and returns committed live rows and total", async () => {
  db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, progress)
    VALUES ('RefreshArtist', 'rw-live', '{"artistId":"rw-live","artistName":"Bastille"}', 'queued', 0),
           ('RefreshArtist', 'rw-done', '{}', 'completed', 100)
  `).run();
  const result = await runRead("liveCommands", 50, 0, { statuses: ["queued", "started"] });
  assert.equal(result.total, 1);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].status, "queued");
  db.prepare("DELETE FROM commands WHERE ref_id IN ('rw-live', 'rw-done')").run();
});

test("asking the same again and again gives two answers: the running one and one with the changes", async () => {
  const ask = () => runRead("artists", { limit: 7, offset: 0 });
  const first = ask();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('later-artist', 'Bakermat')").run();
  db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id)
    SELECT (SELECT MIN(id) FROM Libraries), id FROM ArtistMetadata WHERE mbid = 'later-artist'
  `).run();
  const later = await Promise.all(Array.from({ length: 50 }, ask));

  assert.equal(new Set(later).size, 1, "one answer for all who asked in the meantime");
  assert.ok(later[0].items.some((artist) => artist.name === "Bakermat"));
  assert.notEqual(await first, later[0]);
  assert.notEqual(await ask(), later[0], "nothing is kept");
  db.prepare("DELETE FROM LibraryArtists WHERE artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE mbid = 'later-artist')").run();
});

test("a read that fails rejects its own caller only", async () => {
  await assert.rejects(runRead("albumPage", { toString: () => "x" } as never));
  assert.equal((await runRead("libraryStats")).artists.monitored, 1);
});

test("looking through the whole library does not hold up the pages", async () => {
  const addFiles = db.prepare(`
    WITH RECURSIVE numbers(n) AS (SELECT @from UNION ALL SELECT n + 1 FROM numbers WHERE n < @from + 1999)
    INSERT INTO TrackFiles (artist_metadata_id, canonical_artist_mbid, library_id, file_path, relative_path, library_root, filename, extension, file_type)
    SELECT artist.id, artist.mbid, (SELECT MIN(id) FROM Libraries), '/music/' || n || '.flac', n || '.flac', 'music', n || '.flac', 'flac', 'track'
    FROM numbers, ArtistMetadata artist WHERE artist.mbid = 'read-worker-artist'
  `);
  for (let from = 0; from < 20_000; from += 2000) addFiles.run({ from });

  let done = false;
  const preview = runRead("unmonitoredFiles").finally(() => { done = true; });
  let answered = 0;
  while (!done) {
    await Promise.all([runRead("libraryStats"), runRead("libraryStats")]);
    if (!done) answered += 1;
  }
  await preview;
  assert.ok(answered >= 5, `${answered} pairs of reads answered in the meantime`);
});
