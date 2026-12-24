import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("listener-counts");
const { db, dbModule } = await openActiveSchemaDb();
const { refreshListenerCounts } = await import("./listener-count-service.js");
const { updateConfig } = await import("../config/config.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const mbid = (digit: string) => `${digit.repeat(8)}-0000-4000-8000-000000000000`;
const [KNOWN, UNKNOWN, NOT_FOLLOWED, ALBUM] = ["a", "b", "c", "d"].map(mbid);
const artistPopularity = (id: string) => db.prepare("SELECT popularity FROM ArtistMetadata WHERE mbid = ?").pluck().get(id);
const albumPopularity = () => db.prepare("SELECT popularity FROM Albums WHERE mbid = ?").pluck().get(ALBUM);

const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").pluck().get();
for (const [id, policy] of [[KNOWN, "all"], [UNKNOWN, "new"], [NOT_FOLLOWED, "none"]]) {
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name, popularity) VALUES (?, ?, 100)").run(id, id).lastInsertRowid;
  db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path) VALUES (?, ?, ?, ?)").run(library, artist, policy, id);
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

test("for one artist only that artist is asked for", async () => {
  answer = (path) => path === "/1/popularity/artist" ? [{ artist_mbid: UNKNOWN, total_user_count: 3 }] : [];
  await refreshListenerCounts(UNKNOWN);
  assert.deepEqual(sent, [{ artist_mbids: [UNKNOWN] }]);
  assert.equal(artistPopularity(UNKNOWN), 3);
});

test("ListenBrainz gets at most one call per second, also from two refreshes at once", async () => {
  answer = () => [];
  await Promise.all([refreshListenerCounts(KNOWN), refreshListenerCounts(KNOWN)]);
  assert.equal(sentAt.length, 4);
  // A timer may fire a few milliseconds early.
  for (const [index, at] of sentAt.slice(1).entries()) assert.ok(at - sentAt[index] >= 980, `${at - sentAt[index]} ms apart`);
});

test("an answer that cannot be used leaves the last numbers in place", async () => {
  const warnings = mock.method(console, "warn", () => {});
  answer = () => ({ error: "try again later" });
  await refreshListenerCounts();
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(artistPopularity(KNOWN), 450);
});

test("nothing is asked when ListenBrainz is switched off", async () => {
  updateConfig("metadata", { enable_discovery: false });
  await refreshListenerCounts();
  assert.deepEqual(sent, []);
});
