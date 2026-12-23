import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-artist-page-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.JWT_SECRET = "artist-page-test";

const { db, initDatabase, closeDatabase } = await import("../../database.js");
const { catalogProviderRegistry } = await import("../catalog/index.js");
const { ensureAlbumInCatalog } = await import("../metadata/album-hydration.js");
const { loadArtist, loadArtistPage } = await import("./artist-page.js");
initDatabase();

const catalog = catalogProviderRegistry.getActive();
const { getArtist, getReleaseGroup } = catalog;
afterEach(() => Object.assign(catalog, { getArtist, getReleaseGroup }));
after(() => {
  closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const IDENTITY = { includeReleaseGroups: false, includeTracks: false, includeVideos: false, includeStatistics: false };
const ALBUMS = { ...IDENTITY, includeReleaseGroups: true };
const BAD_BLOOD = "a0000000-0000-4000-8000-000000000001";
const POMPEII = "a0000000-0000-4000-8000-000000000002";

function catalogArtist(mbid: string, name: string, albums: object[] = []) {
  let calls = 0;
  catalog.getArtist = (async () => {
    calls += 1;
    return {
      id: mbid, artistname: name, sortname: name, type: "Group", overview: `${name} biography.`,
      images: [{ CoverType: "Poster", Url: "https://images.example/poster.jpg" }], Albums: albums,
    };
  }) as unknown as typeof catalog.getArtist;
  return () => calls;
}

const storedRows = () => ["ArtistMetadata", "Albums", "AlbumEditions", "Tracks", "commands"]
  .map((table) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
const listed = (page: any) => page.rows.map((row: any) =>
  [row.modules[0].title, row.modules[0].items.map((item: any) => item.title)]);

test("browsing an artist the database does not know reads the catalog once and stores nothing", async () => {
  const mbid = "7808accb-6395-4b25-858c-678bbb73896b";
  const calls = catalogArtist(mbid, "Bastille", [
    { Id: BAD_BLOOD, Title: "Bad Blood", Type: "Album", SecondaryTypes: [], ReleaseDate: "2013-03-04" },
    { Id: POMPEII, Title: "Pompeii", Type: "Single", SecondaryTypes: [], ReleaseDate: "2013-02-24" },
  ]);
  const before = storedRows();

  const [identity, albums] = await Promise.all([loadArtistPage(mbid, IDENTITY), loadArtistPage(mbid, ALBUMS)]);
  const header = await loadArtist(mbid);

  assert.equal(calls(), 1);
  assert.deepEqual(storedRows(), before);
  assert.equal(identity.artist.name, "Bastille");
  assert.equal(identity.artist.bio, "Bastille biography.");
  assert.equal(identity.artist.is_monitored, false);
  assert.match(identity.artist.picture, /^\/media-cover-proxy\//);
  assert.deepEqual(listed(albums), [["Albums", ["Bad Blood"]], ["Singles", ["Pompeii"]]]);
  assert.equal(header?.name, "Bastille");
  assert.equal(header?.is_monitored, false);
});

test("an artist known from one shared album is shown with the whole discography", async () => {
  const mbid = "3a0c0d1a-c1d2-4e5f-8a9b-0c1d2e3f4a5b";
  const shared = "b0000000-0000-4000-8000-000000000001";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Bakermat')").run(mbid);
  db.prepare(`INSERT INTO Albums (mbid, artist_mbid, title, primary_type, first_release_date)
    VALUES (?, ?, 'The Ringmaster', 'Album', '2020-06-05')`).run(shared, mbid);
  catalogArtist(mbid, "Bakermat", [
    { Id: shared, Title: "The Ringmaster", Type: "Album", SecondaryTypes: [], ReleaseDate: "2020-06-05" },
    { Id: "b0000000-0000-4000-8000-000000000002", Title: "The Spirit", Type: "Album", SecondaryTypes: [], ReleaseDate: "2023-05-05" },
  ]);
  const before = storedRows();

  const page = await loadArtistPage(mbid, ALBUMS);

  assert.deepEqual(listed(page), [["Albums", ["The Spirit", "The Ringmaster"]]]);
  assert.equal(page.album_count, 2);
  assert.equal(page.artist.bio, "Bakermat biography.");
  assert.deepEqual(storedRows(), before);
});

test("an unknown artist has no page, and a catalog that fails leaves what is stored", async () => {
  catalog.getArtist = async () => { throw new Error("offline"); };
  const stored = "4b0c0d1a-c1d2-4e5f-8a9b-0c1d2e3f4a5b";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Stored')").run(stored);

  assert.equal(await loadArtistPage("5c0c0d1a-c1d2-4e5f-8a9b-0c1d2e3f4a5b", IDENTITY), null);
  assert.equal(await loadArtistPage("not-an-mbid", IDENTITY), null);
  assert.equal((await loadArtistPage(stored, ALBUMS)).artist.name, "Stored");
});

test("the header of a known artist does not wait for the catalog", async () => {
  const mbid = "6b0c0d1a-c1d2-4e5f-8a9b-0c1d2e3f4a5b";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Guest')").run(mbid);
  catalog.getArtist = () => new Promise(() => {});
  assert.equal((await loadArtistPage(mbid, IDENTITY)).artist.name, "Guest");
});

test("opening an album stores that album once and not the rest of its artist's discography", async () => {
  const artistMbid = "6d0c0d1a-c1d2-4e5f-8a9b-0c1d2e3f4a5b";
  const albumMbid = "c0000000-0000-4000-8000-000000000001";
  const artistCalls = catalogArtist(artistMbid, "Dire Straits");
  let calls = 0;
  catalog.getReleaseGroup = (async () => {
    calls += 1;
    return {
      id: albumMbid, artistid: artistMbid, title: "Making Movies", type: "Album", secondarytypes: [], releasedate: "1980-10-17",
      images: [], Releases: [{
        Id: "d0000000-0000-4000-8000-000000000001", Title: "Making Movies", Status: "Official", Country: [], Media: [], TrackCount: 1,
        Tracks: [{
          Id: "e0000000-0000-4000-8000-000000000001", RecordingId: "f0000000-0000-4000-8000-000000000001",
          MediumNumber: 1, TrackPosition: 1, TrackNumber: "1", TrackName: "Tunnel of Love", DurationMs: 490_000,
        }],
      }],
    };
  }) as unknown as typeof catalog.getReleaseGroup;

  await Promise.all([ensureAlbumInCatalog(albumMbid), ensureAlbumInCatalog(albumMbid)]);
  await ensureAlbumInCatalog(albumMbid);

  assert.equal(calls, 1);
  assert.equal(artistCalls(), 0);
  assert.deepEqual(db.prepare(`
    SELECT album.title AS album, track.title AS track FROM Albums album
    JOIN AlbumEditions edition ON edition.release_group_mbid = album.mbid
    JOIN Tracks track ON track.release_mbid = edition.mbid
    WHERE album.mbid = ?
  `).all(albumMbid), [{ album: "Making Movies", track: "Tunnel of Love" }]);
});
