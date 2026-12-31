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
const { AlbumCommandService } = await import("../../services/music/album-command-service.js");
const { syncFollowedPlaylists } = await import("../../services/music/playlist-service.js");
const { streamingProviderManager } = await import("../../services/providers/index.js");

const { resolveMediaCoverProxyUrl } = await import("../../services/metadata/media-cover-service.js");
const { updateConfig } = await import("../../services/config/config.js");

const { storeOfferAvailability } = await import("../../services/download/offer-availability.js");
const { catalogProviderRegistry } = await import("../../services/catalog/index.js");

/** What MusicBrainz knows of artists that are not in the library. */
const catalogue: { artists: any[]; albums: Record<string, any>; fetched: string[] } = { artists: [], albums: {}, fetched: [] };
Object.assign(catalogProviderRegistry.getActive(), {
  search: async (name: string) => ({ artists: catalogue.artists.filter(({ artistname }) => artistname.replace("\u2010", "-") === name), albums: [] }),
  getArtist: async (id: string) => catalogue.artists.find((artist) => artist.id === id),
  getReleaseGroup: async (id: string) => {
    catalogue.fetched.push(id);
    return catalogue.albums[id];
  },
});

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
  const { handleDownloadPlaylist } = await import("../../services/commands/handlers/maintenance-handlers.js");
  const { CommandQueueManager } = await import("../../services/commands/command-queue-manager.js");
  const runQueued = async () => {
    for (const id of db.prepare("SELECT id FROM commands WHERE name = 'DownloadPlaylist' AND status = 'queued'").pluck().all() as number[]) {
      await handleDownloadPlaylist(CommandQueueManager.get(id) as any, { updateCommandDescription: () => undefined } as any);
      db.prepare("DELETE FROM commands WHERE id = ?").run(id);
    }
  };
  const asked = () => [
    ...db.prepare("SELECT provider || ' ' || provider_id FROM DownloadQueue ORDER BY id").pluck().all(),
    ...(db.prepare("SELECT payload FROM commands WHERE name = 'ImportProviderArtists' ORDER BY id").pluck().all() as string[]).map((payload) => JSON.parse(payload).importArtistIds),
  ];
  db.exec(`INSERT OR IGNORE INTO LibraryArtists (library_id, artist_metadata_id)
    SELECT library.id, artist.id FROM Libraries library, ArtistMetadata artist WHERE library.name = 'Stereo' AND artist.name = 'Dire Straits'`);
  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits"), listed("Unknown song", "Somebody")];
  await ask(MIX, "PUT");
  await runQueued();
  assert.deepEqual(asked(), [], "following alone downloads nothing");

  const { body } = await ask(MIX, "PUT", { downloadMode: "tracks" });
  assert.equal(body.downloadMode, "tracks");
  assert.deepEqual(asked(), [], "looking up the tracks does not hold up the page");
  await runQueued();
  assert.deepEqual(asked(), ["test-service p-Expresso Love"], "not the track you have, nor one of an artist MusicBrainz does not know");
  await ask(MIX, "PUT", { downloadMode: "artists" });
  await runQueued();
  assert.deepEqual(asked(), ["test-service p-Expresso Love", ["a-Somebody"]]);

  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  tracks = () => [listed("Something else", "Dire Straits"), listed("Unknown song", "Somebody"), listed("Expresso Love", "Dire Straits")];
  await syncFollowedPlaylists();
  assert.deepEqual(asked(), ["test-service p-Something else"], "only what is new on the list");

  const track = mbid(7).replace(/0$/, "5");
  const downloadFailed = () => db.prepare("INSERT INTO commands (name, status, payload) VALUES ('DownloadTrack', 'failed', ?)")
    .run(JSON.stringify({ canonicalTrackMbid: track }));
  const nextDay = async () => {
    db.exec("DELETE FROM DownloadQueue");
    await syncFollowedPlaylists();
    db.exec("DELETE FROM commands");
    return asked();
  };
  downloadFailed();
  assert.deepEqual(await nextDay(), ["test-service p-Expresso Love"], "a track whose download failed is asked for again");
  assert.deepEqual(await nextDay(), [], "but not one that arrived, also when its file is gone");
  downloadFailed();
  storeOfferAvailability(db, { provider: "test-service", entityType: "track", providerId: "p-Expresso Love" }, "unavailable", "Other music");
  assert.deepEqual(await nextDay(), [], "nor from a source that delivered something else");
  storeOfferAvailability(db, { provider: "test-service", entityType: "track", providerId: "p-Expresso Love" }, "available", "");
  assert.deepEqual(await nextDay(), ["test-service p-Expresso Love"], "it waits for a source that has it");
  assert.equal((await ask(MIX, "PUT", { downloadMode: "everything" })).status, 400);

  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  await ask(MIX, "PUT", { downloadMode: "off" });
});

test("a playlist downloads its own tracks of artists you do not have, and nothing else of them", async () => {
  const { requestNewMusic } = await import("../../services/music/playlist-service.js");
  const artist = "aaaaaaaa-0000-4000-8000-000000000001";
  const [album, other] = ["bbbbbbbb-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002"];
  const song = (n: number, title: string) => ({
    Id: `cccccccc-0000-4000-8000-00000000000${n}`, RecordingId: `dddddddd-0000-4000-8000-00000000000${n}`,
    ArtistId: artist, TrackName: title, TrackNumber: String(n), TrackPosition: n, MediumNumber: 1, DurationMs: 300_000,
  });
  const group = (id: string, title: string) => ({ Id: id, Title: title, Type: "Album", SecondaryTypes: [], ReleaseStatuses: ["Official"] });
  catalogue.artists = [{
    id: artist, artistname: "New\u2010comer", sortname: "New-comer", type: "Group", images: [], links: [], artistaliases: [],
    Albums: [group(album, "First Album"), group(other, "Second Album")],
  }];
  catalogue.albums[album] = {
    id: album, title: "First Album", artistid: artist, artists: catalogue.artists, type: "Album", secondarytypes: [], releasedate: "2020-01-01", images: [],
    Releases: [{
      Id: "eeeeeeee-0000-4000-8000-000000000001", Title: "First Album", Status: "Official", Country: ["NL"], ReleaseDate: "2020-01-01", TrackCount: 2,
      Media: [{ Position: 1, Format: "Digital", Name: "" }], Tracks: [song(1, "On the list"), song(2, "Not on the list")],
    }],
  };
  catalogue.fetched = [];
  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  const from = { providerId: "", title: "First Album", artist: { providerId: "", name: "New-comer" } };
  tracks = () => [listed("On the list", "New-comer", { album: from }), listed("Never recorded", "New-comer", { album: from })];
  await ask(MIX, "PUT", { downloadMode: "tracks" });
  const playlist = db.prepare("SELECT id FROM Playlists WHERE list_id = 'mix:1'").pluck().get() as number;
  await requestNewMusic(playlist);

  assert.deepEqual(db.prepare("SELECT provider_id FROM DownloadQueue").pluck().all(), ["p-On the list"]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM commands WHERE name = 'ImportProviderArtists'").pluck().get(), 0);
  assert.equal(db.prepare(`
    SELECT COUNT(*) FROM LibraryArtists member JOIN ArtistMetadata artist ON artist.id = member.artist_metadata_id WHERE artist.mbid = ?
  `).pluck().get(artist), 0, "the artist is not followed");
  assert.equal(catalogue.fetched.includes(other), false, "only the album of the track is looked up");
  assert.ok(
    db.prepare("SELECT recording_id FROM PlaylistTracks WHERE playlist_id = ? AND title = 'On the list'").pluck().get(playlist),
    "the track is linked to what was found",
  );

  catalogue.fetched = [];
  await syncFollowedPlaylists();
  assert.deepEqual(catalogue.fetched, [], "a track the artist does not have is looked up once");

  // Now the albums: what a click on the album itself does, for each album once.
  const monitored = () => db.prepare(`
    SELECT DISTINCT album.title FROM LibraryAlbums chosen JOIN Albums album ON album.id = chosen.release_group_id ORDER BY album.title
  `).pluck().all();
  const policies = () => db.prepare(`
    SELECT DISTINCT member.policy FROM LibraryArtists member JOIN ArtistMetadata artist ON artist.id = member.artist_metadata_id WHERE artist.mbid = ?
  `).pluck().all(artist);
  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  await ask(MIX, "PUT", { downloadMode: "albums" });
  await requestNewMusic(playlist);
  assert.deepEqual(monitored(), ["First Album"], "the track came on its own before; now its album is wanted");
  assert.deepEqual(policies(), ["none"], "the rest of the artist is not");
  assert.equal(db.prepare("SELECT COUNT(*) FROM DownloadQueue").pluck().get(), 0, "the album brings the track");
  await AlbumCommandService.setAlbumMonitored(album, false, { kind: "all-audio-libraries" });
  await syncFollowedPlaylists();
  assert.deepEqual(monitored(), [], "an album you removed stays away");
  await ask(MIX, "PUT", { downloadMode: "off" });
  await ask(MIX, "PUT", { downloadMode: "albums" });
  await requestNewMusic(playlist);
  assert.deepEqual(monitored(), [], "also when you choose albums again");
  await ask(MIX, "PUT", { downloadMode: "tracks" });

  // As an import leaves it: in the library for the one track, not followed.
  db.prepare(`INSERT OR IGNORE INTO LibraryArtists (library_id, artist_metadata_id, policy, library_origin)
    SELECT library.id, artist.id, 'none', 'album' FROM Libraries library, ArtistMetadata artist WHERE library.name = 'Stereo' AND artist.mbid = ?`).run(artist);
  await ask(MIX, "PUT", { downloadMode: "artists" });
  await requestNewMusic(playlist);
  assert.deepEqual(
    (db.prepare("SELECT payload FROM commands WHERE name = 'ImportProviderArtists'").pluck().all() as string[]).map((payload) => JSON.parse(payload).importArtistIds),
    [["a-New-comer"]], "asked to follow artists too, the one whose track came earlier is followed as well");

  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  await ask(MIX, "PUT", { downloadMode: "off" });
});

test("the single of a song brings the album it is on, and a compilation of all sorts of artists only the song", async () => {
  const { requestNewMusic } = await import("../../services/music/playlist-service.js");
  const artist = "aaaaaaaa-0000-4000-8000-000000000002";
  const [single, album] = ["bbbbbbbb-0000-4000-8000-000000000003", "bbbbbbbb-0000-4000-8000-000000000004"];
  const laterSingle = "bbbbbbbb-0000-4000-8000-000000000007";
  const songs = { "Hit": "dddddddd-0000-4000-8000-000000000009", "Second hit": "dddddddd-0000-4000-8000-000000000008" };
  const detail = (id: string, title: string, type: string, released: string, names: Array<keyof typeof songs>) => ({
    id, title, artistid: artist, artists: catalogue.artists, type, secondarytypes: [], releasedate: released, images: [],
    Releases: [{
      Id: id.replace(/^b{8}/, "eeeeeeee"), Title: title, Status: "Official", Country: ["NL"], ReleaseDate: released, TrackCount: names.length,
      Media: [{ Position: 1, Format: "Digital", Name: "" }],
      Tracks: names.map((name, index) => ({
        Id: id.replace(/^b{8}-0000/, `cccccccc-000${index}`), RecordingId: songs[name], ArtistId: artist, TrackName: name,
        TrackNumber: String(index + 1), TrackPosition: index + 1, MediumNumber: 1, DurationMs: 300_000,
      })),
    }],
  });
  const group = (id: string, title: string, type: string, released: string) =>
    ({ Id: id, Title: title, Type: type, SecondaryTypes: [], ReleaseStatuses: ["Official"], ReleaseDate: released });
  catalogue.artists = [{
    id: artist, artistname: "Hitmaker", sortname: "Hitmaker", type: "Group", images: [], links: [], artistaliases: [],
    Albums: [group(single, "Hit", "Single", "2021-01-01"), group(album, "The Album", "Album", "2021-06-01"), group(laterSingle, "Second hit", "Single", "2021-09-01")],
  }];
  catalogue.albums[single] = detail(single, "Hit", "Single", "2021-01-01", ["Hit"]);
  catalogue.albums[laterSingle] = detail(laterSingle, "Second hit", "Single", "2021-09-01", ["Second hit"]);
  catalogue.albums[album] = detail(album, "The Album", "Album", "2021-06-01", ["Hit", "Second hit"]);
  seedCanonicalAlbum(db, {
    artistMbid: "89ad4ac3-39f7-470e-963a-56509c546377", artistName: "Various Artists",
    releaseGroupMbid: "bbbbbbbb-0000-4000-8000-000000000005", releaseMbid: "eeeeeeee-0000-4000-8000-000000000005", title: "Now 100",
    tracks: [{ trackMbid: "cccccccc-0000-4000-8000-000000000005", recordingMbid: "dddddddd-0000-4000-8000-000000000005", title: "One of many", position: 1 }],
  });
  db.exec("UPDATE Recordings SET length_ms = 300000 WHERE title = 'One of many'; DELETE FROM commands; DELETE FROM DownloadQueue");
  seedAcceptedProviderTrackMatch(db, {
    provider: "test-service", providerEditionId: "now", providerTrackId: "p-One of many",
    releaseMbid: "eeeeeeee-0000-4000-8000-000000000005", trackMbid: "cccccccc-0000-4000-8000-000000000005",
  });
  const ofSingle = (title: string) => listed(title, "Hitmaker", { album: { providerId: `s-${title}`, title, artist: { providerId: "", name: "Hitmaker" } } });
  tracks = () => [
    ofSingle("Second hit"),
    ofSingle("Hit"),
    listed("One of many", "Somebody"),
  ];
  await ask(MIX, "PUT", { downloadMode: "albums" });
  await requestNewMusic(db.prepare("SELECT id FROM Playlists WHERE list_id = 'mix:1'").pluck().get() as number);
  assert.deepEqual(
    db.prepare("SELECT DISTINCT album.title FROM LibraryAlbums chosen JOIN Albums album ON album.id = chosen.release_group_id").pluck().all(),
    ["The Album"],
  );
  assert.deepEqual(db.prepare("SELECT provider_id FROM DownloadQueue").pluck().all(), ["p-One of many"]);

  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  tracks = () => [listed("Expresso Love", "Dire Straits"), listed("Skateaway", "Dire Straits")];
  await ask(MIX, "PUT", { downloadMode: "off" });
});

test("a list Discogenius makes itself downloads too, after a search at the services", async () => {
  const { requestNewMusic } = await import("../../services/music/playlist-service.js");
  const POPULAR = "discogenius/mix/popular-this-week";
  const [artist, album, track] = [mbid(0), "bbbbbbbb-0000-4000-8000-000000000006", "cccccccc-0000-4000-8000-000000000006"];
  catalogue.artists = [{
    id: artist, artistname: "BTS", sortname: "BTS", type: "Group", images: [], links: [], artistaliases: [],
    Albums: [{ Id: album, Title: "Album", Type: "Album", SecondaryTypes: [], ReleaseStatuses: ["Official"], ReleaseDate: "2026-01-01" }],
  }];
  catalogue.albums[album] = {
    id: album, title: "Album", artistid: artist, artists: catalogue.artists, type: "Album", secondarytypes: [], releasedate: "2026-01-01", images: [],
    Releases: [{
      Id: "eeeeeeee-0000-4000-8000-000000000006", Title: "Album", Status: "Official", Country: ["NL"], ReleaseDate: "2026-01-01", TrackCount: 1,
      Media: [{ Position: 1, Format: "Digital", Name: "" }],
      Tracks: [{ Id: track, RecordingId: mbid(2), ArtistId: artist, TrackName: "SWIM", TrackNumber: "1", TrackPosition: 1, MediumNumber: 1, DurationMs: 200_000 }],
    }],
  };
  updateConfig("metadata", { enable_discovery: true });
  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
  const choose = async (downloadMode: string) => {
    assert.equal((await ask(POPULAR, "PUT", { downloadMode })).status, 200);
    await requestNewMusic(db.prepare("SELECT id FROM Playlists WHERE list_id = 'popular-this-week'").pluck().get() as number);
  };
  const policies = () => db.prepare(`
    SELECT DISTINCT member.policy FROM LibraryArtists member JOIN ArtistMetadata artist ON artist.id = member.artist_metadata_id WHERE artist.mbid = ?
  `).pluck().all(artist);

  await choose("tracks");
  const searched = (db.prepare("SELECT payload FROM commands WHERE name = 'FindTrack'").pluck().all() as string[]).map((payload) => JSON.parse(payload));
  assert.deepEqual(searched.map(({ canonicalTrackMbid, download }) => [canonicalTrackMbid, download.title]), [[track, "SWIM"]]);
  assert.deepEqual(policies(), []);
  db.exec("UPDATE commands SET status = 'failed'");
  await choose("tracks");
  assert.equal(db.prepare("SELECT COUNT(*) FROM commands WHERE name = 'FindTrack' AND status = 'queued'").pluck().get(), 1, "searched again after a failure");
  await choose("albums");
  assert.deepEqual(policies(), ["none"]);
  const artistsWithout = async (name: string) => {
    db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON LibraryArtists
      WHEN NEW.artist_metadata_id = (SELECT id FROM ArtistMetadata WHERE name = '${name}') BEGIN SELECT RAISE(ABORT, 'no'); END`);
    await choose("artists");
    db.exec("DROP TRIGGER refuse");
  };
  const requested = (title: string) => db.prepare("SELECT requested FROM PlaylistTracks WHERE title = ?").pluck().all(title);
  await artistsWithout("Dire Straits");
  assert.deepEqual(policies(), ["all"], "also when another artist of the list fails");
  assert.deepEqual(requested("A new song"), [null], "that one is asked for again");
  await ask(POPULAR, "DELETE");
  db.exec("DELETE FROM LibraryArtists; DELETE FROM LibraryAlbums");
  await artistsWithout("BTS");
  assert.deepEqual(requested("SWIM"), [null], "also when the song itself could be downloaded");

  await ask(POPULAR, "DELETE");
  updateConfig("metadata", { enable_discovery: false });
  db.exec("DELETE FROM commands; DELETE FROM DownloadQueue");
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
    if (/(?:FROM|JOIN)\s+ArtistMetadata\s+artist[\s\S]*RecordingArtistCredits/i.test(sql)) sameArtistQueries += 1;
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
    await syncFollowedPlaylists();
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

test("resolving a playlist with >= 3 distinct unresolved artists batches same-artist lookup into <= 1 query", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { getPlaylist } = await import("../../services/music/playlist-service.js");

  const a1 = mbid(1).replace(/00$/, "a1");
  const a2 = mbid(2).replace(/00$/, "a2");
  const a3 = mbid(3).replace(/00$/, "a3");
  const rg1 = mbid(1).replace(/00$/, "b1");
  const rg2 = mbid(2).replace(/00$/, "b2");
  const rg3 = mbid(3).replace(/00$/, "b3");
  const ed1 = mbid(1).replace(/00$/, "c1");
  const ed2 = mbid(2).replace(/00$/, "c2");
  const ed3 = mbid(3).replace(/00$/, "c3");
  const recAlpha = mbid(1).replace(/00$/, "d1");
  const recAlphaLive = mbid(1).replace(/00$/, "d2");
  const recBeta = mbid(2).replace(/00$/, "d3");
  const recBetaOffLen = mbid(2).replace(/00$/, "d4");
  const recGamma = mbid(3).replace(/00$/, "d5");

  seedCanonicalAlbum(db, {
    artistMbid: a1, artistName: "Alpha Band", releaseGroupMbid: rg1, releaseMbid: ed1, title: "Alpha LP",
    tracks: [
      { trackMbid: mbid(1).replace(/00$/, "e1"), recordingMbid: recAlpha, title: "Alpha Song", position: 1 },
      { trackMbid: mbid(1).replace(/00$/, "e2"), recordingMbid: recAlphaLive, title: "Alpha Song (live)", position: 2 },
    ],
  });
  seedCanonicalAlbum(db, {
    artistMbid: a2, artistName: "Beta Band", releaseGroupMbid: rg2, releaseMbid: ed2, title: "Beta LP",
    tracks: [
      { trackMbid: mbid(2).replace(/00$/, "e3"), recordingMbid: recBeta, title: "Beta Song", position: 1 },
      { trackMbid: mbid(2).replace(/00$/, "e4"), recordingMbid: recBetaOffLen, title: "Beta Off Length", position: 2 },
    ],
  });
  seedCanonicalAlbum(db, {
    artistMbid: a3, artistName: "Gamma Band", releaseGroupMbid: rg3, releaseMbid: ed3, title: "Gamma LP",
    tracks: [
      { trackMbid: mbid(3).replace(/00$/, "e5"), recordingMbid: recGamma, title: "Gamma Song", position: 1 },
    ],
  });
  db.prepare("UPDATE Recordings SET length_ms = 200000 WHERE mbid IN (?, ?)").run(recAlpha, recAlphaLive);
  db.prepare("UPDATE Recordings SET length_ms = 240000 WHERE mbid = ?").run(recBeta);
  db.prepare("UPDATE Recordings SET length_ms = 260000 WHERE mbid = ?").run(recBetaOffLen);
  db.prepare("UPDATE Recordings SET length_ms = 320000 WHERE mbid = ?").run(recGamma);
  for (const [artistName, recMbids] of [
    ["Alpha Band", [recAlpha, recAlphaLive]],
    ["Beta Band", [recBeta, recBetaOffLen]],
    ["Gamma Band", [recGamma]],
  ] as const) {
    for (const recMbid of recMbids) {
      db.prepare(`
        INSERT OR IGNORE INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name)
        SELECT recording.id, artist.id, 0, artist.name
        FROM Recordings recording, ArtistMetadata artist
        WHERE recording.mbid = ? AND artist.name = ?
      `).run(recMbid, artistName);
    }
  }

  tracks = () => [
    listed("Alpha Song", "alpha band", { providerId: "p-batch-u1", duration: 200 }),
    listed("Beta Off Length", "Beta Band", { providerId: "p-batch-u2", duration: 240 }),
    listed("Beta Song", "BETA BAND", { providerId: "p-batch-u3", duration: 240 }),
    listed("Gamma Song", "Gamma Band", { providerId: "p-batch-u4", duration: 320 }),
  ];

  const originalPrepare = Database.prototype.prepare;
  let sameArtistExecutions = 0;
  const sameArtistSqls: string[] = [];
  Database.prototype.prepare = function (this: InstanceType<typeof Database>, sql: string) {
    const stmt = originalPrepare.call(this, sql);
    if (/(?:FROM|JOIN)\s+ArtistMetadata\b[\s\S]*RecordingArtistCredits/i.test(sql)) {
      sameArtistSqls.push(sql);
      const origAll = stmt.all as (...params: unknown[]) => unknown[];
      stmt.all = ((...args: unknown[]) => {
        sameArtistExecutions += 1;
        return origAll.apply(stmt, args);
      }) as typeof stmt.all;
    }
    return stmt;
  } as typeof Database.prototype.prepare;

  try {
    const detail = await getPlaylist({ provider: "test-service", category: "mix", listId: "mix:1" });
    assert.equal(sameArtistExecutions, 1, `expected <= 1 batched ArtistMetadata/RecordingArtistCredits query execution, got ${sameArtistExecutions}`);
    assert.match(sameArtistSqls[0] ?? "", /INDEXED BY idx_artist_metadata_name/i);
    assert.deepEqual(
      detail.tracks.map(({ title, state, albumMbid }) => [title, state, albumMbid]),
      [
        ["Alpha Song", "available", rg1],
        ["Beta Off Length", "unknown", null],
        ["Beta Song", "available", rg2],
        ["Gamma Song", "available", rg3],
      ],
    );
  } finally {
    Database.prototype.prepare = originalPrepare;
    db.prepare("DELETE FROM RecordingArtistCredits WHERE recording_id IN (SELECT id FROM Recordings WHERE mbid IN (?, ?, ?, ?, ?))")
      .run(recAlpha, recAlphaLive, recBeta, recBetaOffLen, recGamma);
    db.prepare("DELETE FROM Tracks WHERE recording_mbid IN (?, ?, ?, ?, ?)").run(recAlpha, recAlphaLive, recBeta, recBetaOffLen, recGamma);
    db.prepare("DELETE FROM Recordings WHERE mbid IN (?, ?, ?, ?, ?)").run(recAlpha, recAlphaLive, recBeta, recBetaOffLen, recGamma);
    db.prepare("DELETE FROM AlbumEditions WHERE mbid IN (?, ?, ?)").run(ed1, ed2, ed3);
    db.prepare("DELETE FROM Albums WHERE mbid IN (?, ?, ?)").run(rg1, rg2, rg3);
    db.prepare("DELETE FROM ArtistMetadata WHERE mbid IN (?, ?, ?)").run(a1, a2, a3);
  }
});

test("playlist-service ignores files and edition monitoring in disabled libraries", async () => {
  const { getPlaylist } = await import("../../services/music/playlist-service.js");
  const stereoLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const spatialLibrary = db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number };
  assert.equal(
    db.prepare("SELECT enabled FROM Libraries WHERE id = ?").pluck().get(spatialLibrary.id),
    0,
    "Spatial library must be disabled by default in test fixture",
  );

  const disabledRg = mbid(4).replace(/00$/, "f1");
  const disabledEd = mbid(4).replace(/00$/, "f2");
  const disabledRec = mbid(4).replace(/00$/, "f3");
  const disabledTrk = mbid(4).replace(/00$/, "f4");
  const enabledRg = mbid(5).replace(/00$/, "f5");
  const enabledEd = mbid(5).replace(/00$/, "f6");
  const enabledRec = mbid(5).replace(/00$/, "f7");
  const enabledTrk = mbid(5).replace(/00$/, "f8");
  const onlyDisabledRg = mbid(6).replace(/00$/, "f9");
  const onlyDisabledEd = mbid(6).replace(/00$/, "fa");
  const onlyDisabledRec = mbid(6).replace(/00$/, "fb");
  const onlyDisabledTrk = mbid(6).replace(/00$/, "fc");

  seedCanonicalAlbum(db, {
    artistMbid: mbid(9), artistName: "Dire Straits", releaseGroupMbid: disabledRg, releaseMbid: disabledEd, title: "Disabled Lib Album",
    tracks: [{ trackMbid: disabledTrk, recordingMbid: disabledRec, title: "Disabled Lib Song", position: 1 }],
  });
  seedCanonicalAlbum(db, {
    artistMbid: mbid(9), artistName: "Dire Straits", releaseGroupMbid: enabledRg, releaseMbid: enabledEd, title: "Enabled Lib Album",
    tracks: [{ trackMbid: enabledTrk, recordingMbid: enabledRec, title: "Disabled Lib Song", position: 1 }],
  });
  seedCanonicalAlbum(db, {
    artistMbid: mbid(9), artistName: "Dire Straits", releaseGroupMbid: onlyDisabledRg, releaseMbid: onlyDisabledEd, title: "Only Disabled Album",
    tracks: [{ trackMbid: onlyDisabledTrk, recordingMbid: onlyDisabledRec, title: "Only In Disabled Lib", position: 1 }],
  });
  db.prepare("UPDATE Recordings SET length_ms = 210000 WHERE mbid IN (?, ?, ?)").run(disabledRec, enabledRec, onlyDisabledRec);
  for (const recMbid of [disabledRec, enabledRec, onlyDisabledRec]) {
    db.prepare(`
      INSERT OR IGNORE INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name)
      SELECT recording.id, artist.id, 0, artist.name
      FROM Recordings recording, ArtistMetadata artist
      WHERE recording.mbid = ? AND artist.name = 'Dire Straits'
    `).run(recMbid);
  }

  // Recording 1 has both a file and LibraryEditions monitoring ONLY in disabled Spatial.
  db.prepare(`
    INSERT INTO TrackFiles (recording_id, library_id, library_root, library_slot, file_path, relative_path, filename, extension, file_type, file_class)
    SELECT id, ?, ?, 'spatial', ?, 'disabled-lib-song.m4a', 'disabled-lib-song.m4a', 'm4a', 'track', 'audio'
    FROM Recordings WHERE mbid = ?
  `).run(spatialLibrary.id, path.join(tempDir, "spatial"), path.join(tempDir, "spatial", "disabled-lib-song.m4a"), disabledRec);
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version)
    SELECT ?, id, 'auto', 1 FROM AlbumEditions WHERE mbid IN (?, ?)
  `).run(spatialLibrary.id, disabledEd, onlyDisabledEd);
  db.prepare(`
    INSERT INTO TrackFiles (recording_id, library_id, library_root, library_slot, file_path, relative_path, filename, extension, file_type, file_class)
    SELECT id, ?, ?, 'spatial', ?, 'only-disabled.m4a', 'only-disabled.m4a', 'm4a', 'track', 'audio'
    FROM Recordings WHERE mbid = ?
  `).run(spatialLibrary.id, path.join(tempDir, "spatial"), path.join(tempDir, "spatial", "only-disabled.m4a"), onlyDisabledRec);

  // Recording 2 is monitored in enabled Stereo (no file yet).
  db.prepare(`
    INSERT INTO LibraryEditions (library_id, edition_id, selection_mode, curation_version)
    SELECT ?, id, 'auto', 1 FROM AlbumEditions WHERE mbid = ?
  `).run(stereoLibrary.id, enabledEd);

  tracks = () => [
    listed("Disabled Lib Song", "Dire Straits", { providerId: "p-disabled-vs-enabled", duration: 210 }),
    listed("Only In Disabled Lib", "Dire Straits", { providerId: "p-only-disabled", duration: 210 }),
  ];

  try {
    const detail = await getPlaylist({ provider: "test-service", category: "mix", listId: "mix:1" });
    assert.deepEqual(
      detail.tracks.map(({ title, state, albumMbid }) => [title, state, albumMbid]),
      [
        ["Disabled Lib Song", "wanted", enabledRg],
        ["Only In Disabled Lib", "available", onlyDisabledRg],
      ],
      "files and monitoring in disabled libraries must not outrank enabled libraries or mark tracks wanted/downloaded",
    );
  } finally {
    db.prepare("DELETE FROM TrackFiles WHERE relative_path IN ('disabled-lib-song.m4a', 'only-disabled.m4a')").run();
    db.prepare("DELETE FROM LibraryEditions WHERE edition_id IN (SELECT id FROM AlbumEditions WHERE mbid IN (?, ?, ?))")
      .run(disabledEd, enabledEd, onlyDisabledEd);
    db.prepare("DELETE FROM RecordingArtistCredits WHERE recording_id IN (SELECT id FROM Recordings WHERE mbid IN (?, ?, ?))")
      .run(disabledRec, enabledRec, onlyDisabledRec);
    db.prepare("DELETE FROM Tracks WHERE recording_mbid IN (?, ?, ?)").run(disabledRec, enabledRec, onlyDisabledRec);
    db.prepare("DELETE FROM Recordings WHERE mbid IN (?, ?, ?)").run(disabledRec, enabledRec, onlyDisabledRec);
    db.prepare("DELETE FROM AlbumEditions WHERE mbid IN (?, ?, ?)").run(disabledEd, enabledEd, onlyDisabledEd);
    db.prepare("DELETE FROM Albums WHERE mbid IN (?, ?, ?)").run(disabledRg, enabledRg, onlyDisabledRg);
  }
});
