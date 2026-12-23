import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { toRemoteFolder } from "./folder-mapping.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-media-servers-"));
const configDir = path.join(tempRoot, "config");
fs.mkdirSync(configDir, { recursive: true });

process.env.DB_PATH = path.join(tempRoot, "active.db");
process.env.DISCOGENIUS_CONFIG_DIR = configDir;
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";

let database: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let changes: typeof import("./library-changes.js");
let reconcile: typeof import("./media-server-reconcile.js");

const PLEX_TOKEN = "super-secret-plex-token-123";
const JELLYFIN_KEY = "super-secret-jellyfin-key-456";

const PLEX_FOLDERS = { plex_music_path: "/music", plex_spatial_path: "/atmos", plex_video_path: "/clips" };
const JELLYFIN_FOLDERS = { jellyfin_music_path: "D:\\Media\\albums", jellyfin_spatial_path: "D:\\Media\\atmos", jellyfin_video_path: "" };

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let plexServer: http.Server;
let jellyfinServer: http.Server;
let plexUrl = "";
let jellyfinUrl = "";
let plexRequests: RecordedRequest[] = [];
let jellyfinRequests: RecordedRequest[] = [];

let plexArtists: object[] = [];
let plexAlbums: object[] = [];
let plexTracks: object[] = [];
let failingPlexRequest: string | null = null;
let jellyfinAlbums: object[] = [];

function startServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        handler(req, body, res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

before(async () => {
  database = await import("../../database.js");
  database.initDatabase();
  configModule = await import("../config/config.js");
  changes = await import("./library-changes.js");
  reconcile = await import("./media-server-reconcile.js");

  const plex = await startServer((req, body, res) => {
    plexRequests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    });
    assert.equal(req.headers["x-plex-token"], PLEX_TOKEN);
    assert.equal((req.url ?? "").includes(PLEX_TOKEN), false, "Plex token must never appear in URL");

    if (req.url === "/library/sections") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        MediaContainer: {
          Directory: [
            { key: "1", title: "Music", type: "artist", Location: [{ path: "/music" }] },
            { key: "5", title: "Atmos", type: "artist", Location: [{ path: "/atmos" }] },
            { key: "7", title: "Clips", type: "movie", Location: [{ path: "/clips" }] },
          ],
        },
      }));
      return;
    }

    const listed = /^\/library\/sections\/1\/all\?type=(8|9|10)/.exec(req.url ?? "");
    if (listed) {
      const start = Number(new URL(req.url!, "http://plex").searchParams.get("X-Plex-Container-Start") ?? 0);
      const Metadata = listed[1] === "8" ? plexArtists : listed[1] === "9" ? plexAlbums : plexTracks.slice(start, start + 2_000);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ MediaContainer: { Metadata } }));
      return;
    }
    if (failingPlexRequest && req.url?.startsWith(failingPlexRequest)) {
      res.writeHead(500);
      res.end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  plexServer = plex.server;
  plexUrl = plex.url;

  const jellyfin = await startServer((req, body, res) => {
    jellyfinRequests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    });
    assert.equal(req.headers["x-emby-token"], JELLYFIN_KEY);
    assert.equal((req.url ?? "").includes(JELLYFIN_KEY), false, "Jellyfin API key must never appear in URL");

    if (req.url?.startsWith("/Items?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Items: jellyfinAlbums }));
      return;
    }

    if (req.url === "/Library/VirtualFolders") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { ItemId: "f", Name: "Films", CollectionType: "movies", Locations: ["D:\\Films"] },
        { ItemId: "m", Name: "Muziek", CollectionType: "music", Locations: ["D:\\Media\\albums"] },
      ]));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  jellyfinServer = jellyfin.server;
  jellyfinUrl = jellyfin.url;

  configModule.updateConfig("media_servers", {
    plex_enabled: true,
    plex_url: plexUrl,
    plex_token: PLEX_TOKEN,
    ...PLEX_FOLDERS,
    jellyfin_enabled: true,
    jellyfin_url: jellyfinUrl,
    jellyfin_api_key: JELLYFIN_KEY,
    ...JELLYFIN_FOLDERS,
  });
});

beforeEach(() => {
  plexRequests = [];
  jellyfinRequests = [];
  plexArtists = plexAlbums = plexTracks = jellyfinAlbums = [];
  failingPlexRequest = null;
  for (const table of ["TrackFiles", "AlbumEditions", "Albums", "ArtistMetadata"]) database.db.prepare(`DELETE FROM ${table}`).run();
});

after(async () => {
  await Promise.all([
    new Promise<void>((resolve) => plexServer.close(() => resolve())),
    new Promise<void>((resolve) => jellyfinServer.close(() => resolve())),
  ]);
  database.closeDatabase();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const id = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const VARIOUS_ARTISTS = "89ad4ac3-39f7-470e-963a-56509c546377";
const DIRE = id("1");
const ALBUM = id("2");
const STANDARD = id("3");
const DELUXE = id("4");
const COMPILATION = id("5");

/** One album in two editions, and a compilation, each in a folder of its own. */
async function seedLibrary() {
  const { music } = await libraryRoots();
  const { db } = database;
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, 'Dire Straits'), (2, ?, 'Various Artists')").run(DIRE, VARIOUS_ARTISTS);
  const album = db.prepare("INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title) VALUES (?, ?, ?, ?, ?)");
  album.run(10, ALBUM, 1, DIRE, "Making Movies");
  album.run(11, id("6"), 2, VARIOUS_ARTISTS, "Hits");
  const edition = db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES (?, ?, ?, ?, ?, ?)");
  edition.run(20, STANDARD, 10, ALBUM, DIRE, "Making Movies");
  edition.run(21, DELUXE, 10, ALBUM, DIRE, "Making Movies");
  edition.run(22, COMPILATION, 11, id("6"), VARIOUS_ARTISTS, "Hits");
  const file = db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, file_path, relative_path, library_root, filename, extension, file_type, quality)
    VALUES (1, 10, ?, ?, ?, 'music', ?, 'flac', 'track', 'LOSSLESS')
  `);
  for (const [editionId, folder] of [[20, "Dire/Standard"], [21, "Dire/Deluxe"], [22, "Various/Hits"]] as const) {
    for (const name of ["1.flac", "2.flac", "3.flac"]) file.run(editionId, path.join(music, folder, name), `${folder}/${name}`, name);
  }
}

const plexTrack = (artist: string, album: string, file: string) => ({
  ratingKey: file, parentRatingKey: album, grandparentRatingKey: artist, Media: [{ Part: [{ file: `/music/${file}` }] }],
});
const plexItem = (ratingKey: string, title: string, guid: string, mbid?: string) => ({
  ratingKey, title, guid, Guid: mbid ? [{ id: `mbid://${mbid}` }] : [],
});
const changesInPlex = () => plexRequests.filter(({ method }) => method !== "GET").map(({ url }) => decodeURIComponent(url));

const scannedByPlex = () => plexRequests.filter((request) => request.url.includes("/refresh?path="))
  .map((request) => [request.url.split("/")[3], new URL(request.url, plexUrl).searchParams.get("path")]);
const toldToJellyfin = () => jellyfinRequests.filter((request) => request.url === "/Library/Media/Updated")
  .flatMap((request) => (JSON.parse(request.body).Updates as Array<{ Path: string }>).map((update) => update.Path));

/** The library folders on disk, each with one album folder. */
async function libraryRoots() {
  const roots = { music: path.join(tempRoot, "stereo"), spatial: path.join(tempRoot, "spatial"), video: path.join(tempRoot, "video") };
  configModule.updateConfig("path", { music_path: roots.music, spatial_path: roots.spatial, video_path: roots.video });
  for (const root of Object.values(roots)) fs.mkdirSync(path.join(root, "AFROJACK", "Album"), { recursive: true });
  return roots;
}

test("each changed folder is scanned once, only in the Plex library that has it", async () => {
  const roots = await libraryRoots();
  const album = (root: string) => path.join(root, "AFROJACK", "Album");
  changes.libraryFoldersChanged(album(roots.music), album(roots.music), album(roots.spatial), album(roots.video), tempRoot, roots.music);
  await changes.tellMediaServers();

  assert.deepEqual(scannedByPlex(), [["1", "/music/AFROJACK/Album"], ["5", "/atmos/AFROJACK/Album"], ["7", "/clips/AFROJACK/Album"]]);
  assert.deepEqual(toldToJellyfin(), ["D:/Media/albums/AFROJACK/Album", "D:/Media/atmos/AFROJACK/Album", album(roots.video)]);

  plexRequests = [];
  await changes.tellMediaServers();
  assert.deepEqual(scannedByPlex(), [], "a folder is not scanned again without a new change");
});

test("stereo and spatial in one Plex library are both scanned there", async () => {
  const roots = await libraryRoots();
  configModule.updateConfig("media_servers", { plex_spatial_path: "/music/Atmos" });
  try {
    changes.libraryFoldersChanged(path.join(roots.music, "AFROJACK", "Album"), path.join(roots.spatial, "AFROJACK", "Album"));
    await changes.tellMediaServers();
    assert.deepEqual(scannedByPlex(), [["1", "/music/AFROJACK/Album"], ["1", "/music/Atmos/AFROJACK/Album"]]);
  } finally {
    configModule.updateConfig("media_servers", PLEX_FOLDERS);
  }
});

test("deleting an album's files makes the servers look at what is left of the artist", async () => {
  const roots = await libraryRoots();
  const { removeLibraryFile } = await import("../mediafiles/recycle-bin.js");
  const album = path.join(roots.music, "AFROJACK", "Album");
  fs.writeFileSync(path.join(album, "01.flac"), "audio");
  removeLibraryFile(path.join(album, "01.flac"));
  fs.rmSync(album, { recursive: true });
  const gone = path.join(roots.music, "Gone", "Album");
  changes.libraryFoldersChanged(gone);
  await changes.tellMediaServers();
  assert.deepEqual(scannedByPlex(), [["1", "/music/AFROJACK"], ["1", "/music/Gone"]]);
});

test("a video converted into the library is reported too", {
  skip: spawnSync("ffmpeg", ["-version"]).status !== 0,
}, async () => {
  const roots = await libraryRoots();
  const { OrganizerService } = await import("../mediafiles/organizer.js");
  const source = path.join(tempRoot, "clip.mkv");
  assert.equal(spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10", "-t", "1", source]).status, 0);
  const clip = path.join(roots.video, "AFROJACK", "Album", "clip.mp4");
  const { withAlbumFolders } = await import("../commands/disk-admission.js");
  await withAlbumFolders([path.dirname(clip)], { role: "import", commandId: 0 }, () =>
    (OrganizerService as unknown as { placeVideo(from: string, to: string): Promise<void> }).placeVideo(source, clip));
  assert.equal(fs.existsSync(clip), true);
  await changes.tellMediaServers();
  assert.deepEqual(scannedByPlex(), [["7", "/clips/AFROJACK/Album"]]);
});

test("Windows folders are the same with either slash and in any case", () => {
  const folders = [{ key: "music" as const, local: "C:\\Library\\", remote: "/data" }];
  assert.equal(toRemoteFolder("c:/library/stereo-music", folders), "/data/stereo-music");
  assert.equal(toRemoteFolder("C:\\Library-old", folders), null);
});

test("the check tells in which library of the server each folder is", async () => {
  const { checkMediaServer } = await import("./media-server-check.js");
  database.db.prepare("UPDATE Libraries SET enabled = 1").run();
  const separate = await checkMediaServer("plex");
  assert.equal(separate.status, "ok");
  assert.deepEqual(separate.folders, [
    { key: "music", path: "/music", libraries: ["Music"] },
    { key: "spatial", path: "/atmos", libraries: ["Atmos"] },
    { key: "video", path: "/clips", libraries: ["Clips"] },
  ]);
  assert.deepEqual(separate.server_folders[1], { library: "Atmos", path: "/atmos" });

  const jellyfin = await checkMediaServer("jellyfin");
  assert.equal(jellyfin.status, "warning");
  assert.deepEqual(jellyfin.folders.map(({ key, libraries }) => [key, libraries]), [["music", ["Muziek"]], ["spatial", []], ["video", []]]);

  database.db.prepare("UPDATE Libraries SET enabled = 0 WHERE name = 'Spatial'").run();
  assert.equal((await checkMediaServer("jellyfin")).status, "ok", "a library that is off, and videos, are not missed");

  configModule.updateConfig("media_servers", { plex_url: "http://127.0.0.1:1" });
  try {
    const down = await checkMediaServer("plex");
    assert.equal(down.status, "error");
    assert.match(down.message, /^Plex could not be reached: /);
    assert.equal(down.message.includes(PLEX_TOKEN), false);
  } finally {
    configModule.updateConfig("media_servers", { plex_url: plexUrl });
  }
});

test("the one folder pair that 2.33 stored becomes a folder per library", async () => {
  const { Config } = await import("../config/config.js");
  const saved = configModule.getConfigSection("media_servers");
  const from = path.dirname(Config.getMusicPath());
  try {
    database.db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('settings.media_servers', ?)")
      .run(JSON.stringify({ plex_enabled: true, plex_music_section_id: "1", plex_path_from: `${from}/`, plex_path_to: "/data" }));
    const upgraded = configModule.getConfigSection("media_servers")!;
    assert.equal(upgraded.plex_enabled, true);
    assert.equal(upgraded.plex_music_path, `/data/${path.basename(Config.getMusicPath())}`);
    assert.equal(upgraded.plex_video_path, `/data/${path.basename(Config.getVideoPath())}`);
    assert.equal(upgraded.jellyfin_music_path, "");

    configModule.updateConfig("media_servers", { plex_music_path: "" });
    assert.equal(configModule.getConfigSection("media_servers")!.plex_music_path, "", "an emptied folder stays empty");
  } finally {
    configModule.updateConfig("media_servers", saved!);
  }
});

test("the settings never return the secrets, and saving another field keeps them", async () => {
  const express = (await import("express")).default;
  const app = express().use(express.json()).use("/config", (await import("../../routes/v1/config.js")).default);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/config/media-servers`;
  try {
    const saved = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plex_video_path: " /a ", plex_enabled: "yes", unknown: "x" }),
    });
    assert.equal(saved.status, 200);
    const text = await (await fetch(url)).text();
    assert.equal(text.includes(PLEX_TOKEN) || text.includes(JELLYFIN_KEY), false);
    const config = JSON.parse(text);
    assert.equal(config.plex_token_configured, true);
    assert.equal(config.plex_video_path, "/a");
    assert.equal(config.plex_enabled, true);
    assert.equal(configModule.getConfigSection("media_servers")!.plex_token, PLEX_TOKEN);
    assert.equal((await fetch(`${url}/kodi/test`, { method: "POST" })).status, 404);
  } finally {
    configModule.updateConfig("media_servers", PLEX_FOLDERS);
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an artist and an edition that Plex shows twice become one, with the release's MusicBrainz ID", async () => {
  await seedLibrary();
  plexArtists = [plexItem("101", "Dire Straits", "local://1"), plexItem("102", "Dire Straits", "plex://artist/a", DIRE)];
  plexAlbums = [plexItem("201", "Making Movies", "local://2"), plexItem("202", "Making Movies", "local://3")];
  plexTracks = [
    plexTrack("101", "201", "Dire/Standard/1.flac"),
    plexTrack("102", "202", "Dire/Standard/2.flac"),
    plexTrack("102", "202", "Dire/Standard/3.flac"),
  ];

  const found = await reconcile.compareWithServer("plex", false);
  assert.deepEqual(found.split, [{ kind: "artist", title: "Dire Straits" }, { kind: "album", title: "Making Movies" }]);
  assert.deepEqual(found.misidentified, [{ kind: "album", title: "Making Movies" }]);
  assert.deepEqual(changesInPlex(), []);

  await reconcile.compareWithServer("plex", true);
  assert.deepEqual(changesInPlex(), [
    "/library/sections/1/merge?ids=102,101",
    "/library/sections/1/merge?ids=202,201",
    `/library/metadata/202/match?guid=mbid://${STANDARD}&name=Making+Movies`,
    "/library/metadata/202/refresh",
  ]);
});

test("two editions of one album stay two albums, whichever edition Plex took for them", async () => {
  await seedLibrary();
  plexArtists = [plexItem("101", "Dire Straits", "plex://artist/a", DIRE)];
  plexAlbums = [plexItem("201", "Making Movies", "plex://album/a", STANDARD), plexItem("202", "Making Movies", "plex://album/a", STANDARD)];
  plexTracks = [plexTrack("101", "201", "Dire/Standard/1.flac"), plexTrack("101", "202", "Dire/Deluxe/1.flac")];

  const report = await reconcile.compareWithServer("plex", true);
  assert.equal(report.albums, 2);
  assert.deepEqual([report.split, report.misidentified, report.mixed], [[], [], []]);
  assert.deepEqual(changesInPlex(), []);
});

test("editions that Plex put together are reported and left alone", async () => {
  await seedLibrary();
  plexArtists = [plexItem("101", "Dire Straits", "plex://artist/a")];
  plexAlbums = [plexItem("201", "Making Movies", "local://1")];
  plexTracks = [plexTrack("101", "201", "Dire/Standard/1.flac"), plexTrack("101", "201", "Dire/Deluxe/1.flac")];

  const report = await reconcile.compareWithServer("plex", true);
  assert.deepEqual(report.mixed, ["Making Movies"]);
  assert.deepEqual(changesInPlex(), []);
});

test("the performers Plex shows for a compilation are not made into Various Artists", async () => {
  await seedLibrary();
  plexArtists = [plexItem("101", "Dire Straits", "plex://artist/a", DIRE), plexItem("102", "Queen", "local://1")];
  plexAlbums = [plexItem("201", "Hits", "plex://album/a", COMPILATION)];
  plexTracks = [plexTrack("101", "201", "Various/Hits/1.flac"), plexTrack("102", "201", "Various/Hits/2.flac")];

  const report = await reconcile.compareWithServer("plex", true);
  assert.deepEqual([report.split, report.misidentified], [[], []]);
  assert.deepEqual(changesInPlex(), []);
});

test("every page of a large Plex library is read, and one failing repair does not stop the next", async () => {
  await seedLibrary();
  plexArtists = [plexItem("101", "Dire Straits", "plex://artist/a", DIRE)];
  plexAlbums = [plexItem("201", "Making Movies", "local://1"), plexItem("202", "Making Movies (Deluxe)", "local://2")];
  plexTracks = [
    plexTrack("101", "201", "Dire/Standard/1.flac"),
    ...Array.from({ length: 2_000 }, (_, index) => plexTrack("9", "9", `elsewhere/${index}.flac`)),
    plexTrack("101", "202", "Dire/Deluxe/1.flac"),
  ];
  failingPlexRequest = "/library/metadata/201/match";

  const report = await reconcile.compareWithServer("plex", true);
  assert.equal(report.albums, 2);
  assert.equal(report.fixed, 1);
  assert.equal(report.errors.length, 1);
  assert.ok(changesInPlex().includes(`/library/metadata/202/match?guid=mbid://${DELUXE}&name=Making+Movies+(Deluxe)`));
});

test("only albums that Jellyfin takes for another release are read again", async () => {
  await seedLibrary();
  jellyfinAlbums = [
    { Id: "right", Name: "Making Movies", Path: "D:\\Media\\albums\\Dire\\Standard", ProviderIds: { MusicBrainzAlbum: STANDARD.toUpperCase() } },
    { Id: "wrong", Name: "Making Movies (Deluxe)", Path: "D:\\Media\\albums\\Dire\\Deluxe", ProviderIds: { MusicBrainzAlbum: STANDARD } },
    { Id: "other", Name: "Not ours", Path: "D:\\Other\\Album", ProviderIds: {} },
  ];

  const report = await reconcile.compareWithServer("jellyfin", true);
  assert.equal(report.albums, 2);
  assert.deepEqual(report.misidentified, [{ kind: "album", title: "Making Movies (Deluxe)" }]);
  assert.deepEqual(jellyfinRequests.filter(({ method }) => method === "POST").map(({ url }) => url), [
    "/Items/wrong/Refresh?Recursive=true&MetadataRefreshMode=FullRefresh&ReplaceAllMetadata=true",
  ]);
});

test("the comparison is a command, and the settings show how it went", async () => {
  const { lastComparison } = await import("./media-server-check.js");
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { handleReconcileMediaServers } = await import("../commands/handlers/maintenance-handlers.js");
  assert.equal(lastComparison("plex").status, "never");
  const commandId = CommandQueueManager.push("ReconcileMediaServers", { server: "plex", fix: false }, "plex");
  assert.equal(lastComparison("plex").status, "running");
  assert.equal(lastComparison("jellyfin").status, "never");

  await handleReconcileMediaServers(CommandQueueManager.get(commandId) as any, {
    updateCommandDescription: (job: { id: number }, { description }: { description?: string }) =>
      CommandQueueManager.updateState(job.id, { payloadPatch: { description } }),
  } as any);
  CommandQueueManager.complete(commandId);
  assert.deepEqual(lastComparison("plex"), {
    status: "done",
    message: "Compared 0 albums.",
  });
});
