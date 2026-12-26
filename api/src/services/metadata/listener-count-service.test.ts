import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("listener-counts");
const { db, dbModule } = await openActiveSchemaDb();
const { refreshListenerCounts } = await import("./listener-count-service.js");
const { updateConfig } = await import("../config/config.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const mbid = (digit: string) => `${digit.repeat(8)}-0000-4000-8000-000000000000`;
const [KNOWN, UNKNOWN, NOT_FOLLOWED, ALBUM, SONG, OTHER_SONG] = ["a", "b", "c", "d", "e", "f"].map(mbid);
const artistPopularity = (id: string) => db.prepare("SELECT popularity FROM ArtistMetadata WHERE mbid = ?").pluck().get(id);
const songPopularity = (id: string) => db.prepare("SELECT popularity FROM Recordings WHERE mbid = ?").pluck().get(id);
const albumPopularity = () => db.prepare("SELECT popularity FROM Albums WHERE mbid = ?").pluck().get(ALBUM);

const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").pluck().get();
for (const [id, policy] of [[KNOWN, "all"], [UNKNOWN, "new"], [NOT_FOLLOWED, "none"]]) {
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name, popularity) VALUES (?, ?, 100)").run(id, id).lastInsertRowid;
  db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path) VALUES (?, ?, ?, ?)").run(library, artist, policy, id);
  if (id === UNKNOWN) continue;
  db.prepare("INSERT INTO Recordings (mbid, artist_metadata_id, artist_mbid, title, popularity) VALUES (?, ?, ?, 'Song', 55)").run(id === KNOWN ? SONG : OTHER_SONG, artist, id);
  db.prepare("INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name) SELECT id, artist_metadata_id, 0, title FROM Recordings WHERE artist_metadata_id = ?").run(artist);
  if (id === KNOWN) db.prepare("INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, 'Album')").run(ALBUM, artist, id);
}

let answer: (path: string) => unknown;
const sent: unknown[] = [];
const sentAt: number[] = [];
mock.method(globalThis, "fetch", async (input: string, init: { body: string }) => {
  sent.push(JSON.parse(init.body));
  sentAt.push(performance.now());
  return Response.json(answer(new URL(input).pathname));
});
beforeEach(() => { sent.length = 0; sentAt.length = 0; });

test("popularity is the number of listeners on ListenBrainz; one it does not know has none", async () => {
  answer = (path) => path === "/1/popularity/artist"
    ? [{ artist_mbid: KNOWN, total_listen_count: 9000, total_user_count: 450 }, { artist_mbid: UNKNOWN, total_listen_count: null, total_user_count: null }]
    : [{ release_group_mbid: ALBUM, total_listen_count: 800, total_user_count: 70 }];
  await refreshListenerCounts();
  assert.deepEqual([artistPopularity(KNOWN), artistPopularity(UNKNOWN), albumPopularity()], [450, null, 70]);
  assert.deepEqual(sent, [{ artist_mbids: [KNOWN, UNKNOWN] }, { release_group_mbids: [ALBUM] }], "only followed artists are asked for");
});

test("for one artist the songs are asked for too, and nobody else's", async () => {
  answer = (path) => path === "/1/popularity/artist" ? [{ artist_mbid: KNOWN, total_user_count: 460 }]
    : path === "/1/popularity/recording" ? [{ recording_mbid: SONG, total_user_count: 60 }] : [];
  await refreshListenerCounts(KNOWN);
  assert.deepEqual(sent, [{ artist_mbids: [KNOWN] }, { release_group_mbids: [ALBUM] }, { recording_mbids: [SONG] }]);
  assert.deepEqual([artistPopularity(KNOWN), songPopularity(SONG), songPopularity(OTHER_SONG)], [460, 60, 55]);
});

test("ListenBrainz gets at most one call per second, also from two refreshes at once", async () => {
  answer = () => [];
  await Promise.all([refreshListenerCounts(KNOWN), refreshListenerCounts(KNOWN)]);
  assert.equal(sentAt.length, 6);
  // A timer may fire a few milliseconds early.
  for (const [index, at] of sentAt.slice(1).entries()) assert.ok(at - sentAt[index] >= 980, `${at - sentAt[index]} ms apart`);
});

test("an answer that cannot be used leaves the last numbers in place", async () => {
  const warnings = mock.method(console, "warn", () => {});
  answer = () => ({ error: "try again later" });
  await refreshListenerCounts();
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(artistPopularity(KNOWN), 460);
});

test("nothing is asked when ListenBrainz is switched off", async () => {
  updateConfig("metadata", { enable_discovery: false });
  await refreshListenerCounts();
  assert.deepEqual(sent, []);
});

test("listener-counts writes in bounded 25-row chunks and skips unchanged rows", async () => {
  const { captureSqliteWriteLockLabels, takeSqliteWriteLockLabels } = await import("../commands/worker/sqlite-write-lock.js");
  updateConfig("metadata", { enable_discovery: true });
  const batchIds = Array.from({ length: 60 }, (_, index) =>
    `${(index + 1).toString(16).padStart(8, "0")}-1111-4000-8000-000000000000`);
  for (const id of batchIds) {
    const rowId = db.prepare("INSERT INTO ArtistMetadata (mbid, name, popularity) VALUES (?, ?, 1)").run(id, id).lastInsertRowid;
    db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path) VALUES (?, ?, 'all', ?)").run(library, rowId, id);
  }
  answer = (path) => path === "/1/popularity/artist"
    ? batchIds.map((id, index) => ({ artist_mbid: id, total_user_count: 1000 + index }))
    : [];

  captureSqliteWriteLockLabels(true);
  takeSqliteWriteLockLabels();
  await refreshListenerCounts();
  const changedLabels = takeSqliteWriteLockLabels();
  assert.ok(
    changedLabels.filter((label) => label === "listener-counts").length >= 3,
    `expected at least 3 chunks for 60 changed artists, got: ${changedLabels.join(", ")}`,
  );
  assert.equal(artistPopularity(batchIds[0]), 1000);
  assert.equal(artistPopularity(batchIds[59]), 1059);

  takeSqliteWriteLockLabels();
  await refreshListenerCounts();
  const unchangedLabels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);
  assert.equal(
    unchangedLabels.filter((label) => label === "listener-counts").length,
    0,
    `expected zero writes when counts are unchanged, got: ${unchangedLabels.join(", ")}`,
  );
});

test("listener-counts diffs counts in memory without a json_each CROSS JOIN lookup", async () => {
  const Database = (await import("better-sqlite3")).default;
  const prepared: string[] = [];
  const originalPrepare = Database.prototype.prepare;
  Database.prototype.prepare = function (this: typeof db, source: string) {
    prepared.push(source);
    return originalPrepare.call(this, source);
  } as typeof originalPrepare;
  try {
    answer = (path) => path === "/1/popularity/artist"
      ? [{ artist_mbid: KNOWN, total_user_count: 460 }]
      : path === "/1/popularity/recording"
        ? [
          { recording_mbid: SONG, total_user_count: 0 },
          { recording_mbid: SONG, total_user_count: 77 },
        ]
        : [];
    await refreshListenerCounts(KNOWN);
  } finally {
    Database.prototype.prepare = originalPrepare;
  }
  assert.equal(prepared.some((sql) => /json_each/i.test(sql)), false, `unexpected json_each SQL: ${prepared.join("\n")}`);
  assert.equal(prepared.some((sql) => /CROSS JOIN/i.test(sql)), false, `unexpected CROSS JOIN SQL: ${prepared.join("\n")}`);
  assert.equal(songPopularity(SONG), 77);
  assert.equal(songPopularity(OTHER_SONG), 55);
});
