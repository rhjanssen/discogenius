import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, mock, test } from "node:test";
import express from "express";
import type { ProviderTrack, StreamingProvider } from "../../services/providers/streaming-provider.js";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("playlists");
const { db, dbModule } = await openActiveSchemaDb();
const { default: playlistsRouter } = await import("./playlists.js");
const { syncFollowedPlaylists } = await import("../../services/music/playlist-service.js");
const { streamingProviderManager } = await import("../../services/providers/index.js");

const root = path.join(tempDir, "stereo");
const mbid = (digit: number) => `${String(digit).repeat(8)}-0000-4000-8000-000000000000`;
const ALBUM = mbid(1);
const EDITION = mbid(2);
const [SKATEAWAY, ROMEO, EXPRESSO, LIVE] = [3, 4, 5, 6].map(mbid);

const listed = (title: string, artistName: string, extra: Partial<ProviderTrack> = {}) => ({
  providerId: `p-${title}`, title, artist: { providerId: `a-${artistName}`, name: artistName },
  album: { providerId: "x", title: "Making Movies", artist: { providerId: "", name: artistName } },
  duration: 300, trackNumber: 1, ...extra,
}) as ProviderTrack;

let tracks: () => ProviderTrack[];
const offered = [{ id: "mix:1", title: "Rock/Mix", image: "https://img.test/1.jpg" }];
streamingProviderManager.registerStreamingProvider({
  id: "test-service",
  name: "Test service",
  capabilities: {},
  isAuthenticated: () => true,
  listImportSources: async () => [
    { category: "followed-artists", label: "Followed artists", requiresListSelection: false },
    { category: "favorite-tracks", label: "Favorite tracks", requiresListSelection: false },
    { category: "mix", label: "Mixes", requiresListSelection: true, lists: offered },
  ],
  getTracksForImportSource: async () => tracks(),
  getMediaUrl: (type: string, id: string) => `https://service.test/${type}/${id}`,
} as unknown as StreamingProvider);

const app = express().use(express.json()).use("/playlists", playlistsRouter);
let base: string;
let server: ReturnType<typeof app.listen>;
const MIX = `test-service/mix/${encodeURIComponent("mix:1")}`;
const ask = async (url: string, method = "GET", body?: object) => {
  const response = await fetch(`${base}/${url}`, {
    method, ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
};
const states = (body: { tracks: Array<{ title: string; state: string }> }) => body.tracks.map(({ title, state }) => [title, state]);

before(async () => {
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/playlists`;
  fs.mkdirSync(root, { recursive: true });
  db.prepare("UPDATE Libraries SET root_path = ? WHERE name = 'Stereo'").run(root);
  seedCanonicalAlbum(db, {
    artistMbid: mbid(9), artistName: "Dire Straits", releaseGroupMbid: ALBUM, releaseMbid: EDITION, title: "Making Movies",
    tracks: [
      { trackMbid: mbid(7).replace(/0$/, "3"), recordingMbid: SKATEAWAY, title: "Skateaway", position: 1 },
      { trackMbid: mbid(7).replace(/0$/, "4"), recordingMbid: ROMEO, title: "Romeo and Juliet", position: 2 },
      { trackMbid: mbid(7).replace(/0$/, "5"), recordingMbid: EXPRESSO, title: "Expresso Love", position: 3 },
      { trackMbid: mbid(7).replace(/0$/, "6"), recordingMbid: LIVE, title: "Solid Rock (live)", position: 4 },
    ],
  });
  db.prepare("UPDATE Recordings SET length_ms = 300000").run();
  db.exec(`
    INSERT OR IGNORE INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name)
    SELECT recording.id, artist.id, 0, artist.name FROM Recordings recording, ArtistMetadata artist WHERE artist.name = 'Dire Straits';
  `);
  seedAcceptedProviderTrackMatch(db, {
    provider: "test-service", providerEditionId: "x", providerTrackId: "p-Something else", releaseMbid: EDITION, trackMbid: mbid(7).replace(/0$/, "4"),
  });
  db.prepare(`
    INSERT INTO TrackFiles (recording_id, library_id, library_root, library_slot, file_path, relative_path, filename, extension, file_type, file_class)
    SELECT id, (SELECT id FROM Libraries WHERE name = 'Stereo'), ?, 'stereo', ?, 'x', 'x', 'flac', 'track', 'audio' FROM Recordings WHERE mbid = ?
  `).run(root, path.join(root, "Dire Straits", "Skateaway.flac"), SKATEAWAY);
});

after(() => {
  server.close();
  closeActiveSchemaDb(dbModule, tempDir);
});

test("shelves list what the services offer together, without the followed artists", async () => {
  streamingProviderManager.registerStreamingProvider({
    id: "second-service", name: "Second service", capabilities: {}, isAuthenticated: () => true,
    listImportSources: async () => [{ category: "mix", label: "Mixes", requiresListSelection: true, lists: [{ id: "2", title: "Jazz" }] }],
    getTracksForImportSource: async () => [],
  } as unknown as StreamingProvider);
  const { body } = await ask("available");
  assert.deepEqual(
    body.shelves.map(({ title, playlists }: any) => [title, playlists.map((list: any) => [list.provider, list.title, list.followed])]),
    [
      ["Favorite tracks", [["test-service", "Favorite tracks", false]]],
      ["Mixes", [["test-service", "Rock/Mix", false], ["second-service", "Jazz", false]]],
    ],
  );
});

test("a playlist shows which tracks you have, and following it keeps them and writes a file for your player", async () => {
  tracks = () => [
    listed("Skateaway", "dire straits"),
    listed("Something else", "Dire Straits"),
    listed("Solid Rock", "Dire Straits"),
    listed("Unknown song", "Somebody"),
    listed("A clip", "Dire Straits", { isVideo: true }),
  ];
  const expected = [["Skateaway", "downloaded"], ["Something else", "available"], ["Solid Rock", "unknown"], ["Unknown song", "unknown"]];

  const preview = await ask(MIX);
  assert.equal(preview.body.followed, false);
  assert.deepEqual(states(preview.body), expected, "the live version is not the studio track, and a video is not a track");
  assert.deepEqual((await ask("")).body, [], "looking at a playlist does not follow it");

  const { body } = await ask(MIX, "PUT");
  assert.equal(body.followed, true);
  assert.deepEqual(states(body), expected);
  assert.equal(body.tracks[1].albumMbid, ALBUM, "the matcher knows this track under another title");
  assert.deepEqual((await ask("")).body.map((list: any) => [list.title, list.trackCount]), [["Rock/Mix", 4]]);

  const [file] = fs.readdirSync(path.join(root, "Playlists"));
  assert.match(file, /^Rock.*Mix \(Test service\)\.m3u8$/);
  assert.equal(
    fs.readFileSync(path.join(root, "Playlists", file), "utf-8"),
    "#EXTM3U\n#PLAYLIST:Rock/Mix\n#EXTINF:300,dire straits - Skateaway\n../Dire Straits/Skateaway.flac\n",
  );
});

test("a refresh takes over a changed list; one that fails keeps the last list and says so", async () => {
  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  await syncFollowedPlaylists();
  assert.deepEqual(states((await ask(MIX)).body), [["Expresso Love", "available"], ["Skateaway", "downloaded"]]);

  mock.method(console, "warn", () => {});
  tracks = () => { throw new Error("The service is down"); };
  await syncFollowedPlaylists();
  const { body } = await ask(MIX);
  assert.equal(body.tracks.length, 2);
  assert.equal(body.syncError, "The service is down");
});

test("a track is recognised as soon as its artist is in the library", async () => {
  tracks = () => [listed("Pompeii", "Bastille")];
  await syncFollowedPlaylists();
  assert.deepEqual(states((await ask(MIX)).body), [["Pompeii", "unknown"]]);

  seedCanonicalAlbum(db, {
    artistMbid: mbid(8), artistName: "Bastille", releaseGroupMbid: mbid(8).replace(/0$/, "1"), releaseMbid: mbid(8).replace(/0$/, "2"), title: "Bad Blood",
    tracks: [{ trackMbid: mbid(8).replace(/0$/, "3"), recordingMbid: mbid(8).replace(/0$/, "4"), title: "Pompeii", position: 1 }],
  });
  db.exec(`
    UPDATE Recordings SET length_ms = 300000 WHERE title = 'Pompeii';
    INSERT OR IGNORE INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name)
    SELECT recording.id, artist.id, 0, artist.name FROM Recordings recording, ArtistMetadata artist WHERE recording.title = 'Pompeii' AND artist.name = 'Bastille';
  `);
  assert.deepEqual(states((await ask(MIX)).body), [["Pompeii", "available"]]);

  tracks = () => [listed("A song MusicBrainz lacks", "Bastille")];
  await syncFollowedPlaylists();
  assert.equal((await ask(MIX)).body.tracks[0].artistMbid, null);
  db.exec(`
    INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('test-service', 'artist', 'a-Bastille', 'Bastille');
    INSERT INTO ProviderArtistMatches (provider_artist_item_id, artist_id, match_state, decision_source, confidence, method, matcher_version)
    SELECT item.id, artist.id, 'accepted', 'automatic', 1, 'exact', 5 FROM ProviderItems item, ArtistMetadata artist WHERE item.entity_type = 'artist' AND artist.name = 'Bastille';
    INSERT OR IGNORE INTO LibraryArtists (library_id, artist_metadata_id)
    SELECT library.id, artist.id FROM Libraries library, ArtistMetadata artist WHERE library.name = 'Stereo' AND artist.name = 'Bastille';
  `);
  assert.equal((await ask(MIX)).body.tracks[0].artistMbid, mbid(8), "an artist you follow does not need adding");

  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  await syncFollowedPlaylists();
});

test("a playlist can ask for new music by itself, each track and artist once", async () => {
  const asked = () => [
    ...db.prepare("SELECT provider || ' ' || provider_id FROM DownloadQueue ORDER BY id").pluck().all(),
    ...(db.prepare("SELECT payload FROM commands ORDER BY id").pluck().all() as string[]).map((payload) => JSON.parse(payload).importArtistIds),
  ];
  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits"), listed("Unknown song", "Somebody")];
  await ask(MIX, "PUT");
  assert.deepEqual(asked(), [], "following alone downloads nothing");

  const { body } = await ask(MIX, "PUT", { downloadMode: "tracks" });
  assert.equal(body.downloadMode, "tracks");
  assert.deepEqual(asked(), ["test-service p-Expresso Love"], "not the track you have, nor one of an unknown artist");
  await ask(MIX, "PUT", { downloadMode: "artists" });
  assert.deepEqual(asked(), ["test-service p-Expresso Love", ["a-Somebody"]]);

  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  tracks = () => [listed("Something else", "Dire Straits"), listed("Unknown song", "Somebody"), listed("Expresso Love", "Dire Straits")];
  await syncFollowedPlaylists();
  assert.deepEqual(asked(), ["test-service p-Something else"], "only what is new on the list");
  assert.equal((await ask(MIX, "PUT", { downloadMode: "everything" })).status, 400);

  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  await ask(MIX, "PUT", { downloadMode: "off" });
});

test("a followed track's album that curation monitors is wanted", async () => {
  db.prepare("INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version) SELECT library.id, edition.id, 'auto', 1 FROM Libraries library, AlbumEditions edition WHERE library.name = 'Stereo'").run();
  assert.deepEqual(states((await ask(MIX)).body)[0], ["Expresso Love", "wanted"]);
});

test("unfollowing removes the playlist and its file, not the music", async () => {
  assert.equal((await ask(MIX, "DELETE")).status, 200);
  assert.deepEqual((await ask("")).body, []);
  assert.deepEqual(fs.readdirSync(path.join(root, "Playlists")), []);
  assert.equal(db.prepare("SELECT COUNT(*) FROM TrackFiles").pluck().get(), 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM PlaylistTracks").pluck().get(), 0);
});

test("a kind of playlist or a service that does not exist is not found", async () => {
  assert.equal((await ask("test-service/album/1")).status, 404);
  assert.equal((await ask("nobody/mix/1")).status, 404);
  assert.equal((await ask("test-service/mix/gone")).status, 404);
});
