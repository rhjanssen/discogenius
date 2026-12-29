import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, mock, test } from "node:test";
import express from "express";
import type { ProviderArtworkRequest, ProviderTrack, StreamingProvider } from "../../services/providers/streaming-provider.js";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("playlists");
const { db, dbModule } = await openActiveSchemaDb();
const { default: playlistsRouter } = await import("./playlists.js");
const { syncFollowedPlaylists } = await import("../../services/music/playlist-service.js");
const { streamingProviderManager } = await import("../../services/providers/index.js");

const { resolveMediaCoverProxyUrl } = await import("../../services/metadata/media-cover-service.js");
const { updateConfig } = await import("../../services/config/config.js");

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
    { category: "favorite-tracks", label: "Favorite tracks", requiresListSelection: false, summary: { itemCount: 17, image: "https://img.test/2.jpg" } },
    { category: "mix", label: "Mixes", requiresListSelection: true, lists: offered },
  ],
  getTracksForImportSource: async () => tracks(),
  getArtworkUrl: async ({ imageId, size }: ProviderArtworkRequest) => `https://service.test/${imageId}/${size}.jpg`,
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

/** What ListenBrainz knows; the rest it does not answer. */
const listenBrainz: Record<string, unknown> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (!url.hostname.endsWith("listenbrainz.org")) return realFetch(input, init);
  return listenBrainz[url.pathname] ? Response.json(listenBrainz[url.pathname]) : new Response("", { status: 503 });
};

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

test("playlists are sorted by what they are, whichever service has them, and an empty list is left out", async () => {
  streamingProviderManager.registerStreamingProvider({
    id: "second-service", name: "Second service", capabilities: {}, isAuthenticated: () => true,
    listImportSources: async () => [
      { category: "favorite-tracks", label: "Liked songs", requiresListSelection: false, summary: { itemCount: 0, image: null } },
      { category: "mix", label: "Home", requiresListSelection: true, lists: [{ id: "2", title: "Jazz" }, { id: "3", title: "Your mix", personal: true }] },
    ],
    getTracksForImportSource: async () => [],
  } as unknown as StreamingProvider);
  const { body } = await ask("available");
  assert.deepEqual(
    body.shelves.map(({ kind, playlists }: any) => [kind, playlists.map((list: any) => [list.provider, list.title, list.trackCount])]),
    [
      ["for-you", [["second-service", "Your mix", null]]],
      ["own", [["test-service", "Favorite tracks", 17]]],
      ["featured", [["test-service", "Rock/Mix", null], ["second-service", "Jazz", null]]],
    ],
  );
});

test("what others play and songs of artists near to yours are playlists too", async () => {
  db.exec(`INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy)
    SELECT library.id, artist.id, 'all' FROM Libraries library, ArtistMetadata artist WHERE library.name = 'Stereo' AND artist.name = 'Dire Straits'`);
  const song = (recording: string | null, title: string, artist: string, artistMbid: string, extra = {}) => ({
    recording_mbid: recording, artist_name: artist, artist_mbids: [artistMbid], release_name: "Album", ...extra, track_name: title,
  });
  Object.assign(listenBrainz, {
    "/1/stats/sitewide/recordings": { payload: { recordings: [
      song(SKATEAWAY, "Skateaway", "Dire Straits", mbid(9)),
      song(null, "Nobody knows this one", "Dire Straits", mbid(9)),
      song(SKATEAWAY, "Skateaway", "Dire Straits", mbid(9)),
      song(mbid(1), "A new song", "Dire Straits", mbid(9)),
      song(mbid(7), "Their third song", "Dire Straits", mbid(9)),
      song(mbid(2), "SWIM", "BTS", mbid(0), { caa_id: 5, caa_release_mbid: "rel" }),
    ] } },
    [`/1/lb-radio/artist/${mbid(9)}`]: {
      [mbid(9)]: [{ recording_mbid: ROMEO, similar_artist_mbid: mbid(9) }],
      [mbid(1)]: [{ recording_mbid: mbid(3).replace(/0$/, "9"), similar_artist_mbid: mbid(1) }],
    },
    "/1/metadata/recording/": {
      [mbid(3).replace(/0$/, "9")]: {
        recording: { name: "People Are Strange", length: 132000 }, artist: { name: "The Doors", artists: [{ artist_mbid: mbid(1) }] }, release: { name: "Strange Days" },
      },
    },
  });

  const { body: popular } = await ask("discogenius/mix/popular-this-week");
  assert.deepEqual(
    popular.tracks.map(({ title, state, artistMbid, duration }: any) => [title, state, artistMbid, duration]),
    [["Skateaway", "downloaded", mbid(9), 300], ["A new song", "unknown", mbid(9), 0], ["SWIM", "unknown", null, 0]],
    "a song counts once, an artist twice, and an artist you follow does not need adding",
  );
  assert.match(popular.image, /^\/media-cover-proxy\//);
  assert.match(popular.tracks[0].cover, new RegExp(`^/media-cover/Albums/${ALBUM}/`), "a song of an album in the catalog shows that album");
  assert.match(popular.tracks[2].cover, /^\/media-cover-proxy\//, "another one what the list has");
  assert.equal(popular.tracks[1].cover, null);
  const { body: weekly } = await ask("discogenius/mix/discover-weekly");
  assert.deepEqual(weekly.tracks.map(({ title, artistName, duration }: any) => [title, artistName, duration]), [["People Are Strange", "The Doors", 132]], "not of an artist you follow already");

  const shelves = Object.fromEntries((await ask("available")).body.shelves.map(({ kind, playlists }: any) => [kind, playlists.map(({ title }: any) => title)]));
  assert.ok(shelves["for-you"].includes("Discover weekly"));
  assert.ok(shelves.featured.includes("Popular this week"));
  updateConfig("metadata", { enable_discovery: false });
  assert.equal((await ask("discogenius/mix/popular-this-week")).status, 404, "not with discovery switched off");
  db.exec("DELETE FROM LibraryArtists");
});

test("a playlist shows which tracks you have, and following it keeps them and writes a file for your player", async () => {
  tracks = () => [
    listed("Skateaway", "dire straits"),
    listed("Something else", "Dire Straits"),
    listed("Solid Rock", "Dire Straits"),
    listed("Unknown song", "Somebody", { album: { providerId: "y", title: "Unknown", artist: { providerId: "", name: "Somebody" }, cover: "cover-id" } }),
    listed("A clip", "Dire Straits", { isVideo: true }),
  ];
  const expected = [["Skateaway", "downloaded"], ["Something else", "available"], ["Solid Rock", "unknown"], ["Unknown song", "unknown"]];

  const preview = await ask(MIX);
  assert.equal(preview.body.followed, false);
  assert.match(preview.body.image, /^\/media-cover-proxy\//, "our own address, so the page can take its colours from the cover");
  assert.deepEqual(states(preview.body), expected, "the live version is not the studio track, and a video is not a track");
  assert.deepEqual((await ask("")).body, [], "looking at a playlist does not follow it");

  const { body } = await ask(MIX, "PUT");
  assert.equal(body.followed, true);
  assert.deepEqual(states(body), expected);
  const cover = resolveMediaCoverProxyUrl(body.tracks[3].cover);
  assert.equal(cover, "https://service.test/cover-id/320.jpg", "the cover at the service, also of music that is not in the catalog");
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

test("following and unfollowing a playlist enqueue SyncMediaServerPlaylists instead of calling Plex or Jellyfin inline", async () => {
  const { resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  const prev = db.prepare("SELECT value FROM config WHERE key = 'settings.media_servers'").pluck().get() as string | undefined;
  let mediaServerCalls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("http://media-server.invalid")) {
      mediaServerCalls += 1;
      throw new Error("route must not call media server inline");
    }
    return savedFetch(input, init);
  };
  try {
    updateConfig("media_servers", { plex_enabled: true, plex_url: "http://media-server.invalid", plex_token: "tok" });
    db.prepare("DELETE FROM commands WHERE name = 'SyncMediaServerPlaylists'").run();
    resetSqliteWriteMutexStatsForTests();
    tracks = () => [listed("Skateaway", "Dire Straits")];
    assert.equal((await ask(MIX, "PUT")).status, 200);
    assert.equal(db.prepare("SELECT COUNT(*) FROM commands WHERE name = 'SyncMediaServerPlaylists' AND status = 'queued'").pluck().get(), 1);
    assert.ok(sqliteWriteMutexDiagnostics().byLabel.some((entry) => entry.label === "playlists:media-server-sync" && entry.grants >= 1));
    db.prepare("DELETE FROM commands WHERE name = 'SyncMediaServerPlaylists'").run();
    resetSqliteWriteMutexStatsForTests();
    assert.equal((await ask(MIX, "DELETE")).status, 200);
    assert.equal(db.prepare("SELECT COUNT(*) FROM commands WHERE name = 'SyncMediaServerPlaylists' AND status = 'queued'").pluck().get(), 1);
    assert.ok(sqliteWriteMutexDiagnostics().byLabel.some((entry) => entry.label === "playlists:media-server-sync" && entry.grants >= 1));
    assert.equal(mediaServerCalls, 0);
  } finally {
    globalThis.fetch = savedFetch;
    if (prev !== undefined) db.prepare("UPDATE config SET value = ? WHERE key = 'settings.media_servers'").run(prev);
    else db.prepare("DELETE FROM config WHERE key = 'settings.media_servers'").run();
  }
});

test("reading a playlist batches recording resolution and skips same-artist scans for downloaded matches", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { getPlaylist } = await import("../../services/music/playlist-service.js");
  const count = 20;
  for (let i = 1; i <= count; i += 1) {
    seedAcceptedProviderTrackMatch(db, {
      provider: "test-service",
      providerEditionId: `batch-ed-${i}`,
      providerTrackId: `p-batch-${i}`,
      releaseMbid: EDITION,
      trackMbid: mbid(7).replace(/0$/, "3"),
    });
  }
  tracks = () => Array.from({ length: count }, (_, idx) => ({
    ...listed(`Skateaway`, "Dire Straits"),
    providerId: `p-batch-${idx + 1}`,
  }));

  const originalPrepare = Database.prototype.prepare;
  let prepareCount = 0;
  let sameArtistQueries = 0;
  Database.prototype.prepare = function (this: InstanceType<typeof Database>, sql: string) {
    prepareCount += 1;
    if (/FROM\s+ArtistMetadata\s+artist[\s\S]*RecordingArtistCredits/i.test(sql)) sameArtistQueries += 1;
    return originalPrepare.call(this, sql);
  } as typeof Database.prototype.prepare;

  try {
    const detail = await getPlaylist({ provider: "test-service", category: "mix", listId: "mix:1" });
    assert.equal(detail.tracks.length, count);
    assert.ok(detail.tracks.every((track) => track.state === "downloaded"));
    assert.equal(sameArtistQueries, 0, "downloaded exact matches must skip same-artist credit scans");
    assert.ok(prepareCount <= 12, `expected batched playlist reads (<= 12 prepares), got ${prepareCount}`);
  } finally {
    Database.prototype.prepare = originalPrepare;
  }
});

test("a song owned via another recording in the same coverage unit is shown as downloaded, written to .m3u8, and not queued again", async () => {
  const singleAlbum = mbid(1).replace(/0$/, "9");
  const singleEdition = mbid(2).replace(/0$/, "9");
  const singleTrack = mbid(7).replace(/0$/, "9");
  const singleRecording = mbid(3).replace(/0$/, "9");
  const sharedIsrc = "GBAAA0000099";

  seedCanonicalAlbum(db, {
    artistMbid: mbid(9),
    artistName: "Dire Straits",
    releaseGroupMbid: singleAlbum,
    releaseMbid: singleEdition,
    title: "Skateaway (Single)",
    tracks: [{ trackMbid: singleTrack, recordingMbid: singleRecording, title: "Skateaway", position: 1 }],
  });
  db.prepare("UPDATE Albums SET primary_type = 'Single' WHERE mbid = ?").run(singleAlbum);
  db.prepare("UPDATE Recordings SET length_ms = 300000, isrcs = ? WHERE mbid IN (?, ?)").run(
    JSON.stringify([sharedIsrc]),
    SKATEAWAY,
    singleRecording,
  );
  db.exec(`
    INSERT OR IGNORE INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name)
    SELECT recording.id, artist.id, 0, artist.name
    FROM Recordings recording, ArtistMetadata artist
    WHERE recording.mbid = '${singleRecording}' AND artist.name = 'Dire Straits';
  `);
  seedAcceptedProviderTrackMatch(db, {
    provider: "test-service",
    providerEditionId: "single-ed-1",
    providerTrackId: "p-single-skateaway",
    releaseMbid: singleEdition,
    trackMbid: singleTrack,
  });

  db.exec("DELETE FROM DownloadQueue; DELETE FROM commands");
  // Provider track is matched to the single recording (with duration outside the 3% same-artist fuzzy window)
  // while the stereo file on disk belongs to the album recording in the same coverage unit (shared ISRC).
  tracks = () => [{
    ...listed("Skateaway", "Dire Straits"),
    providerId: "p-single-skateaway",
    duration: 280,
    album: { providerId: "single-ed-1", title: "Skateaway (Single)", artist: { providerId: "", name: "Dire Straits" } },
  }];

  try {
    const preview = await ask(MIX);
    assert.deepEqual(states(preview.body), [["Skateaway", "downloaded"]], "coverage-unit sibling must preview as downloaded");

    const followed = await ask(MIX, "PUT", { downloadMode: "tracks" });
    assert.equal(followed.status, 200);
    assert.deepEqual(states(followed.body), [["Skateaway", "downloaded"]], "coverage-unit sibling must show as downloaded after follow");
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM DownloadQueue").pluck().get(),
      0,
      "must not queue a duplicate download for a song already owned in the same coverage unit",
    );

    const [file] = fs.readdirSync(path.join(root, "Playlists"));
    assert.ok(file, "expected .m3u8 file to be written for coverage-unit sibling");
    assert.equal(
      fs.readFileSync(path.join(root, "Playlists", file), "utf-8"),
      "#EXTM3U\n#PLAYLIST:Rock/Mix\n#EXTINF:280,Dire Straits - Skateaway\n../Dire Straits/Skateaway.flac\n",
    );
  } finally {
    await ask(MIX, "DELETE");
  }
});

test("refreshing an already-followed playlist still works when it rotates off listImportSources", async () => {
  let rotatedTracks = [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  streamingProviderManager.registerStreamingProvider({
    id: "rotated-service",
    name: "Rotated service",
    capabilities: {},
    isAuthenticated: () => true,
    listImportSources: async () => [],
    getTracksForImportSource: async () => rotatedTracks,
    getMediaUrl: (type: string, id: string) => `https://rotated.test/${type}/${id}`,
  } as unknown as StreamingProvider);

  // Unfollowed playlist that is not offered must still 404.
  assert.equal((await ask("rotated-service/mix/never-followed", "PUT")).status, 404);

  // Already-followed playlist whose mix rotated off listImportSources falls back to stored title & image.
  db.prepare(`
    INSERT INTO Playlists (provider, category, list_id, title, image, download_mode)
    VALUES ('rotated-service', 'mix', 'mix-rotated', 'Yesterday Mix', 'https://rotated.test/old.jpg', 'off')
  `).run();

  try {
    const refreshed = await ask("rotated-service/mix/mix-rotated", "PUT");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.title, "Yesterday Mix");
    assert.equal(resolveMediaCoverProxyUrl(refreshed.body.image), "https://rotated.test/old.jpg");
    assert.deepEqual(states(refreshed.body), [["Expresso Love", "wanted"], ["Skateaway", "downloaded"]]);

    rotatedTracks = [listed("Skateaway", "Dire Straits")];
    await syncFollowedPlaylists();
    const afterSync = await ask("rotated-service/mix/mix-rotated");
    assert.equal(afterSync.body.syncError, null);
    assert.deepEqual(states(afterSync.body), [["Skateaway", "downloaded"]]);
  } finally {
    await ask("rotated-service/mix/mix-rotated", "DELETE");
  }
});

test("relinkUnresolvedPlaylistTracks persists newly resolved NULL recording_ids under playlists:relink", async () => {
  const playlistService = await import("../../services/music/playlist-service.js") as Record<string, unknown>;
  const { resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  assert.equal(typeof playlistService.relinkUnresolvedPlaylistTracks, "function", "playlist-service must export relinkUnresolvedPlaylistTracks");
  const relinkUnresolvedPlaylistTracks = playlistService.relinkUnresolvedPlaylistTracks as () => Promise<number>;

  const pl = db.prepare(`
    INSERT INTO Playlists (provider, category, list_id, title, download_mode)
    VALUES ('test-service', 'playlist', 'relink-test', 'Relink List', 'off')
    RETURNING id
  `).get() as { id: number };
  const romeoId = db.prepare("SELECT id FROM Recordings WHERE mbid = ?").pluck().get(ROMEO) as number;
  const skateawayId = db.prepare("SELECT id FROM Recordings WHERE mbid = ?").pluck().get(SKATEAWAY) as number;

  // Row 1: unresolved NULL row that matches Skateaway.
  // Row 2: already-linked row that must remain untouched.
  // Row 3: unresolved NULL row with no matching recording that stays NULL.
  db.prepare(`
    INSERT INTO PlaylistTracks
      (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, isrc, duration, recording_id)
    VALUES
      (?, 1, 'p-relink-1', 'Skateaway', 'Dire Straits', 'a-Dire Straits', 'Making Movies', NULL, 300, NULL),
      (?, 2, 'p-relink-2', 'Romeo and Juliet', 'Dire Straits', 'a-Dire Straits', 'Making Movies', NULL, 300, ?),
      (?, 3, 'p-relink-3', 'Nonexistent Track', 'Ghost Artist', 'a-Ghost', 'Ghost Album', NULL, 180, NULL)
  `).run(pl.id, pl.id, romeoId, pl.id);

  try {
    resetSqliteWriteMutexStatsForTests();
    const updated = await relinkUnresolvedPlaylistTracks();
    assert.equal(updated, 1);

    const rows = db.prepare("SELECT position, recording_id FROM PlaylistTracks WHERE playlist_id = ? ORDER BY position")
      .all(pl.id) as Array<{ position: number; recording_id: number | null }>;
    assert.deepEqual(rows, [
      { position: 1, recording_id: skateawayId },
      { position: 2, recording_id: romeoId },
      { position: 3, recording_id: null },
    ]);
    assert.ok(
      sqliteWriteMutexDiagnostics().byLabel.some((entry) => entry.label === "playlists:relink" && entry.grants >= 1),
      "relinkUnresolvedPlaylistTracks must persist under withSqliteWriteGate(..., 'playlists:relink')",
    );

    // Calling again with no resolvable NULL rows does not acquire the write mutex.
    resetSqliteWriteMutexStatsForTests();
    assert.equal(await relinkUnresolvedPlaylistTracks(), 0);
    assert.equal(
      sqliteWriteMutexDiagnostics().byLabel.some((entry) => entry.label === "playlists:relink"),
      false,
    );
  } finally {
    db.prepare("DELETE FROM Playlists WHERE id = ?").run(pl.id);
  }
});
