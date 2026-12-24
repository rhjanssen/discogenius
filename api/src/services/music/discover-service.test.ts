import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("discover");
const { db, dbModule } = await openActiveSchemaDb();
const { getFollowedReleases, getPopularMusic, getSimilarArtists } = await import("./discover-service.js");
const { updateConfig } = await import("../config/config.js");
after(() => closeActiveSchemaDb(dbModule, tempDir));

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const stereo = (db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number }).id;
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function seedArtist(mbid: string, policy: string | null) {
  const id = Number(db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(mbid, mbid).lastInsertRowid);
  if (policy) db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path) VALUES (?, ?, ?, ?)").run(stereo, id, policy, mbid);
  return (title: string, date: string | null) => Number(db.prepare(`
    INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type, first_release_date) VALUES (?, ?, ?, ?, 'Album', ?)
  `).run(title, id, mbid, title, date).lastInsertRowid);
}

before(() => {
  const followed = seedArtist("followed", "all");
  const owned = followed("last-month", day(-30));
  db.prepare("INSERT INTO LibraryAlbums (library_id, release_group_id, selection_mode, curation_version) VALUES (?, ?, 'auto', 1)").run(stereo, owned);
  followed("today", day(0));
  followed("next-year", day(400));
  followed("next-week", day(7));
  followed("long-ago", day(-400));
  followed("undated", null);
  followed("some-day-this-month", day(0).slice(0, 7));
  followed("some-day-this-year", day(0).slice(0, 4));
  followed("some-day-in-a-later-month", day(65).slice(0, 7));
  seedArtist("paused", "none")("paused-album", day(-1));
  seedArtist("credited-only", null)("credited-album", day(-1));
});

test("lists what followed artists released lately, newest first, and what is coming, soonest first", () => {
  const { recent, upcoming } = getFollowedReleases();
  assert.deepEqual(recent.map(({ mbid, monitored }) => [mbid, monitored]), [["today", false], ["last-month", true]]);
  assert.deepEqual(upcoming.map(({ mbid }) => mbid), ["next-week", "some-day-in-a-later-month", "next-year"]);
});

test("a library that is switched off does not make an album monitored or an artist followed", () => {
  db.prepare("UPDATE Libraries SET enabled = 0 WHERE id = ?").run(stereo);
  const spatial = (db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number }).id;
  db.prepare("UPDATE Libraries SET enabled = 1 WHERE id = ?").run(spatial);
  try {
    assert.deepEqual(getFollowedReleases(), { recent: [], upcoming: [] });
    db.prepare(`
      INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, path)
      SELECT ?, id, 'all', 'followed' FROM ArtistMetadata WHERE mbid = 'followed'
    `).run(spatial);
    assert.deepEqual(getFollowedReleases().recent.map(({ mbid, monitored }) => [mbid, monitored]), [["today", false], ["last-month", false]]);
  } finally {
    db.prepare("DELETE FROM LibraryArtists WHERE library_id = ?").run(spatial);
    db.prepare("UPDATE Libraries SET enabled = (id = ?)").run(stereo);
  }
});

test("popular music marks what you have, survives a failing list and adds nothing to the library", async () => {
  const requested: string[] = [];
  const answers: Record<string, unknown> = {
    "/1/explore/fresh-releases/": {
      releases: [
        { release_group_mbid: "quiet", release_name: "Quiet", artist_credit_name: "A", artist_mbids: ["little-known"], release_group_primary_type: "Album" },
        { release_group_mbid: "loud", release_name: "Loud", artist_credit_name: "B", artist_mbids: ["famous"], release_group_primary_type: "Album", caa_id: 5, caa_release_mbid: "rel" },
        { release_group_mbid: "loud", release_name: "Loud (deluxe)", artist_credit_name: "B", artist_mbids: ["famous"], release_group_primary_type: "Album" },
        { release_group_mbid: "a-single", release_name: "Single", artist_credit_name: "B", artist_mbids: ["famous"], release_group_primary_type: "Single" },
        { release_group_mbid: null, release_name: "No identity", artist_credit_name: "C", release_group_primary_type: "Album" },
      ],
    },
    "/1/stats/sitewide/artists": {
      artists: [{ artist_mbid: "followed", artist_name: "Followed" }, { artist_mbid: "paused", artist_name: "Paused" }, { artist_mbid: null, artist_name: "Unknown" }],
    },
  };
  mock.method(globalThis, "fetch", async (input: string) => {
    const path = new URL(input).pathname;
    requested.push(path);
    if (path === "/1/popularity/artist") return Response.json([{ artist_mbid: "little-known", total_user_count: 3 }, { artist_mbid: "famous", total_user_count: 9000 }]);
    return answers[path]
      ? Response.json({ payload: answers[path] })
      : new Response("<!DOCTYPE html>", { headers: { "content-type": "text/html" } });
  });
  const before = [count("ArtistMetadata"), count("LibraryArtists"), count("Albums"), count("LibraryAlbums")];

  const warnings = mock.method(console, "warn", () => {});
  const popular = await getPopularMusic();
  assert.match(warnings.mock.calls.map((call) => call.arguments.join(" ")).join("\n"), /albums could not be loaded: the answer is a web page/);
  warnings.mock.restore();
  assert.deepEqual(popular.freshReleases?.map(({ mbid }) => mbid), ["loud", "quiet"], "the best-known artist first");
  assert.match(popular.freshReleases?.[0].cover ?? "", /^\/media-cover-proxy\//);
  assert.equal(popular.freshReleases?.[1].cover, null);
  assert.deepEqual(popular.artists?.map(({ mbid, followed }) => [mbid, followed]), [["followed", true], ["paused", false]]);
  assert.equal(popular.albums, null);

  answers["/1/stats/sitewide/release-groups"] = { release_groups: [{ release_group_mbid: "hit", release_group_name: "Hit", artist_name: "D" }] };
  assert.deepEqual((await getPopularMusic()).albums?.map(({ mbid }) => mbid), ["hit"]);
  assert.equal(requested.length, 5, "only the list that is missing is asked for again");
  assert.deepEqual([count("ArtistMetadata"), count("LibraryArtists"), count("Albums"), count("LibraryAlbums")], before);
});

test("suggests artists near to several of yours first, and never one you follow", async () => {
  seedArtist("second", "new");
  const answers: Record<string, Array<[string, number]>> = {
    followed: [["everybody-plays", 900], ["only-one", 450]],
    second: [["small-but-close", 8], ["followed", 8], ["everybody-plays", 4]],
  };
  const asked: string[] = [];
  mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    const [{ artist_mbids: [artist] }] = JSON.parse(String(init.body));
    asked.push(artist);
    return Response.json(answers[artist].map(([mbid, score]) => ({ artist_mbid: mbid, name: mbid, score })));
  });
  assert.deepEqual((await getSimilarArtists()).artists, [
    { mbid: "everybody-plays", name: "everybody-plays", followed: false, similarTo: ["followed", "second"] },
    { mbid: "small-but-close", name: "small-but-close", followed: false, similarTo: ["second"] },
    { mbid: "only-one", name: "only-one", followed: false, similarTo: ["followed"] },
  ], "the number of listeners of an artist does not count");
  assert.deepEqual(asked.sort(), ["followed", "second"], "only about artists you follow");
});

test("asks ListenBrainz nothing when it is switched off", async () => {
  const fetched = mock.method(globalThis, "fetch", async () => { throw new Error("asked"); });
  updateConfig("metadata", { enable_discovery: false });
  assert.deepEqual(await getPopularMusic(), { enabled: false, freshReleases: null, albums: null, artists: null });
  assert.deepEqual(await getSimilarArtists(), { artists: [] });
  assert.equal(fetched.mock.callCount(), 0);
});
