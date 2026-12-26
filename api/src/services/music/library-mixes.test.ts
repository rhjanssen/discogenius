import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("library-mixes");
const { db, dbModule } = await openActiveSchemaDb();
const { listLibraryMixes, readLibraryMix } = await import("./library-mixes.js");
const { followPlaylist, getPlaylist } = await import("./playlist-service.js");

const root = path.join(tempDir, "stereo");
const uuid = (kind: number, artist: number, song = 0) => `${kind}0000000-0000-4000-8000-${String(artist * 100 + song).padStart(12, "0")}`;
const DAY = 86_400_000;
const MONDAY = Date.UTC(2026, 11, 21);
const ARTISTS = 9;
const SONGS = ["Hit", "B-side", "Not downloaded"];

before(() => {
  fs.mkdirSync(root, { recursive: true });
  db.prepare("UPDATE Libraries SET root_path = ? WHERE name = 'Stereo'").run(root);
  for (let artist = 1; artist <= ARTISTS; artist += 1) {
    seedCanonicalAlbum(db, {
      artistMbid: uuid(9, artist), artistName: `Artist ${artist}`, releaseGroupMbid: uuid(1, artist), releaseMbid: uuid(2, artist), title: `Album ${artist}`,
      tracks: SONGS.map((title, index) => ({
        trackMbid: uuid(3, artist, index), recordingMbid: uuid(4, artist, index), title: `${title} ${artist}`, position: index + 1,
      })),
    });
    db.prepare("UPDATE ArtistMetadata SET genres = ? WHERE mbid = ?").run(JSON.stringify(artist === ARTISTS ? ["Jazz"] : ["Soul", "Pop"]), uuid(9, artist));
    db.prepare("UPDATE Albums SET first_release_date = ? WHERE mbid = ?").run(artist <= 2 ? `2026-12-0${artist}` : "1999-01-01", uuid(1, artist));
  }
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").pluck().get();
  db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) SELECT ?, id, 'all' FROM ArtistMetadata WHERE name LIKE 'Artist %'").run(library);
  db.exec(`
    INSERT INTO ArtistTopTracks (artist_metadata_id, track_id, recording_id, rank)
    SELECT album.artist_metadata_id, track.id, track.recording_id, track.position
    FROM Tracks track JOIN AlbumEditions edition ON edition.id = track.album_edition_id JOIN Albums album ON album.id = edition.release_group_id;
    UPDATE Recordings SET length_ms = 200000, popularity = CASE WHEN title LIKE 'B-side%' THEN 5 ELSE 1 END;
  `);
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, track_id, recording_id, library_id, library_root, library_slot,
      file_path, relative_path, filename, extension, file_type, file_class)
    SELECT album.artist_metadata_id, album.id, edition.id, track.id, track.recording_id, ?, ?, 'stereo', ? || track.title || '.flac', 'x', 'x', 'flac', 'track', 'audio'
    FROM Tracks track JOIN AlbumEditions edition ON edition.id = track.album_edition_id JOIN Albums album ON album.id = edition.release_group_id
    WHERE track.title NOT LIKE 'Not downloaded%'
  `).run(library, root, `${root}/`);
});
after(() => closeActiveSchemaDb(dbModule, tempDir));

const names = (listId: string, now: number) => readLibraryMix(listId, now)!.map(({ title }) => title);

test("there is a mix for each genre that enough of your artists share", () => {
  assert.deepEqual(listLibraryMixes(MONDAY).map(({ title }) => title), ["Weekly mix", "New music", "Pop mix", "Soul mix"]);
});

test("the weekly mix has only music you have, and one song of every artist before a second one", () => {
  const songs = readLibraryMix("weekly", MONDAY)!;
  assert.equal(songs.length, ARTISTS * 2);
  assert.equal(new Set(songs.slice(0, ARTISTS).map(({ artistName }) => artistName)).size, ARTISTS);
  assert.ok(songs.every(({ title }) => !title.startsWith("Not downloaded")));
});

test("the weekly mix stays the same until Monday", () => {
  assert.deepEqual(names("weekly", MONDAY + 7 * DAY - 1), names("weekly", MONDAY));
  assert.notDeepEqual(names("weekly", MONDAY + 7 * DAY), names("weekly", MONDAY));
});

test("a genre mix has the artists of that genre", () => {
  assert.ok(!readLibraryMix("genre:Soul", MONDAY)!.some(({ artistName }) => artistName === `Artist ${ARTISTS}`));
  assert.deepEqual(readLibraryMix("genre:Jazz", MONDAY)!.map(({ artistName }) => artistName), [`Artist ${ARTISTS}`, `Artist ${ARTISTS}`]);
});

test("new music has the most popular song you have of each album of the last months, newest first", () => {
  assert.deepEqual(names("new", MONDAY), ["B-side 2", "B-side 1"]);
});

test("following a mix writes it as a playlist for the media server", async () => {
  const key = { provider: "discogenius", category: "mix" as const, listId: "genre:Soul" };
  await followPlaylist(key);
  const playlist = await getPlaylist(key);
  assert.equal(playlist.title, "Soul mix");
  assert.ok(playlist.tracks.length === 16 && playlist.tracks.every(({ state, albumMbid }) => state === "downloaded" && albumMbid));
  const file = fs.readFileSync(path.join(root, "Playlists", "Soul mix (Discogenius).m3u8"), "utf-8");
  assert.equal(file.match(/\.flac$/gm)?.length, 16);
});

test("listLibraryMixes handles invalid genres JSON and short-circuits artwork lookups, and readLibraryMix batches top-track reads", () => {
  db.prepare("UPDATE ArtistMetadata SET genres = '{bad-json' WHERE mbid = ?").run(uuid(9, ARTISTS));
  db.prepare("UPDATE ArtistMetadata SET images = ? WHERE name LIKE 'Artist %'")
    .run(JSON.stringify([{ coverType: "Poster", url: "https://images.example/poster.jpg" }]));

  const originalPrepare = Database.prototype.prepare;
  let prepareCalls = 0;
  let topTracksQueries = 0;
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    prepareCalls += 1;
    if (/FROM\s+ArtistTopTracks/i.test(sql)) topTracksQueries += 1;
    return originalPrepare.call(this, sql);
  } as typeof Database.prototype.prepare;

  try {
    const mixes = listLibraryMixes(MONDAY);
    assert.equal(mixes.length, 4);
    assert.ok(mixes.every((mix) => Boolean(mix.image)));
    // 1 artistsWithMusic query + at most 1 config lookup per mix (stopped at first artist with artwork).
    assert.ok(prepareCalls <= mixes.length + 1, `expected short-circuited prepares <= ${mixes.length + 1}, got ${prepareCalls}`);

    topTracksQueries = 0;
    const weekly = readLibraryMix("weekly", MONDAY)!;
    assert.equal(weekly.length, ARTISTS * 2);
    assert.equal(topTracksQueries, 1, "expected weekly mix to batch ArtistTopTracks in a single query");
  } finally {
    Database.prototype.prepare = originalPrepare;
    db.prepare("UPDATE ArtistMetadata SET genres = ? WHERE mbid = ?").run(JSON.stringify(["Jazz"]), uuid(9, ARTISTS));
    db.prepare("UPDATE ArtistMetadata SET images = NULL WHERE name LIKE 'Artist %'").run();
  }
});

test("weekly mix gives 50 distinct artists a first song before any gets a second when slice 1 has artists without top tracks", () => {
  const library = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").pluck().get();
  const createdMbids: string[] = [];
  const totalNew = 45;
  for (let i = 1; i <= totalNew; i += 1) {
    const artistNum = ARTISTS + i;
    const artistMbid = uuid(9, artistNum);
    createdMbids.push(artistMbid);
    seedCanonicalAlbum(db, {
      artistMbid,
      artistName: `Extra Artist ${artistNum}`,
      releaseGroupMbid: uuid(1, artistNum),
      releaseMbid: uuid(2, artistNum),
      title: `Extra Album ${artistNum}`,
      tracks: [
        { trackMbid: uuid(3, artistNum, 0), recordingMbid: uuid(4, artistNum, 0), title: `Extra Hit ${artistNum}`, position: 1 },
        { trackMbid: uuid(3, artistNum, 1), recordingMbid: uuid(4, artistNum, 1), title: `Extra B ${artistNum}`, position: 2 },
      ],
    });
    db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) SELECT ?, id, 'all' FROM ArtistMetadata WHERE mbid = ?")
      .run(library, artistMbid);
    db.prepare(`
      INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, track_id, recording_id, library_id, library_root, library_slot,
        file_path, relative_path, filename, extension, file_type, file_class)
      SELECT album.artist_metadata_id, album.id, edition.id, track.id, track.recording_id, ?, ?, 'stereo', ? || track.title || '.flac', 'x', 'x', 'flac', 'track', 'audio'
      FROM Tracks track JOIN AlbumEditions edition ON edition.id = track.album_edition_id JOIN Albums album ON album.id = edition.release_group_id
      WHERE album.artist_mbid = ?
    `).run(library, root, `${root}/`, artistMbid);
    // Leave 4 artists without ArtistTopTracks so batch 1 (50 artists) yields only 46 qualifying artists.
    if (i <= 4) continue;
    db.prepare(`
      INSERT INTO ArtistTopTracks (artist_metadata_id, track_id, recording_id, rank)
      SELECT album.artist_metadata_id, track.id, track.recording_id, track.position
      FROM Tracks track JOIN AlbumEditions edition ON edition.id = track.album_edition_id JOIN Albums album ON album.id = edition.release_group_id
      WHERE album.artist_mbid = ?
    `).run(artistMbid);
  }
  const songs = readLibraryMix("weekly", MONDAY)!;
  // ARTISTS (9) + totalNew (45) - 4 without top tracks = 50 qualifying artists across two batches.
  assert.equal(songs.length, 50);
  assert.equal(new Set(songs.map(({ artistName }) => artistName)).size, 50);
});
