import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { comparablePath, isInside, toLocalFolder, toRemoteFolder } from "./folder-mapping.js";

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
let onPlexRequest: ((req: http.IncomingMessage) => Promise<void> | void) | null = null;
let jellyfinAlbums: object[] = [];
let jellyfinAudioItems: object[] = [];
let failNextJellyfinItemOverviewPost = false;
const jellyfinUsers: object[] = [{ Id: "jf-admin", Policy: { IsAdministrator: true, IsDisabled: false } }];
let mockPlexPlaylists: Array<{ ratingKey: string; title: string; summary: string; smart: boolean; items: string[] }> = [];
let mockJellyfinPlaylists: Array<{ Id: string; Name: string; Overview: string; Genres?: string[]; Tags?: string[]; items: Array<{ Id: string; PlaylistItemId: string }> }> = [];
let failNextPlexPlaylistMetaPut = false;
let nextPlaylistId = 900;

function startServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        void Promise.resolve(handler(req, body, res));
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

  const plex = await startServer(async (req, body, res) => {
    plexRequests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    });
    assert.equal(req.headers["x-plex-token"], PLEX_TOKEN);
    assert.equal((req.url ?? "").includes(PLEX_TOKEN), false, "Plex token must never appear in URL");
    if (onPlexRequest) await onPlexRequest(req);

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

    if (req.url === "/identity") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ MediaContainer: { machineIdentifier: "plex-machine-1" } }));
      return;
    }

    if (req.url === "/playlists?playlistType=audio" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        MediaContainer: {
          Metadata: mockPlexPlaylists.map(({ items: _, ...meta }) => meta),
        },
      }));
      return;
    }

    if (req.url?.startsWith("/playlists?") && req.method === "POST") {
      const params = new URL(req.url, "http://plex").searchParams;
      const uri = params.get("uri") ?? "";
      const keys = uri.split("/library/metadata/")[1]?.split(",").filter(Boolean) ?? [];
      const created = {
        ratingKey: String(++nextPlaylistId),
        title: params.get("title") ?? "",
        summary: "",
        smart: false,
        items: keys,
      };
      mockPlexPlaylists.push(created);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ MediaContainer: { Metadata: [{ ratingKey: created.ratingKey }] } }));
      return;
    }

    const plexPlaylistItems = /^\/playlists\/([^/?]+)\/items(?:\?(.*))?$/.exec(req.url ?? "");
    if (plexPlaylistItems) {
      const target = mockPlexPlaylists.find((p) => p.ratingKey === decodeURIComponent(plexPlaylistItems[1]));
      if (!target) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ MediaContainer: { Metadata: target.items.map((ratingKey) => ({ ratingKey })) } }));
        return;
      }
      if (req.method === "DELETE") {
        target.items = [];
        res.writeHead(200);
        res.end("{}");
        return;
      }
      if (req.method === "PUT") {
        const uri = new URL(req.url!, "http://plex").searchParams.get("uri") ?? "";
        const keys = uri.split("/library/metadata/")[1]?.split(",").filter(Boolean) ?? [];
        target.items.push(...keys);
        res.writeHead(200);
        res.end("{}");
        return;
      }
    }

    const plexPlaylistMeta = /^\/playlists\/([^/?]+)(?:\?(.*))?$/.exec(req.url ?? "");
    if (plexPlaylistMeta) {
      const id = decodeURIComponent(plexPlaylistMeta[1]);
      const index = mockPlexPlaylists.findIndex((p) => p.ratingKey === id);
      if (index === -1) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        if (failNextPlexPlaylistMetaPut) {
          failNextPlexPlaylistMetaPut = false;
          res.writeHead(500);
          res.end();
          return;
        }
        const params = new URL(req.url!, "http://plex").searchParams;
        if (params.has("title")) mockPlexPlaylists[index].title = params.get("title")!;
        if (params.has("summary")) mockPlexPlaylists[index].summary = params.get("summary")!;
        res.writeHead(200);
        res.end("{}");
        return;
      }
      if (req.method === "DELETE") {
        mockPlexPlaylists.splice(index, 1);
        res.writeHead(200);
        res.end("{}");
        return;
      }
    }

    const listed = /^\/library\/sections\/1\/all\?type=(8|9|10)/.exec(req.url ?? "");
    if (listed) {
      const params = new URL(req.url!, "http://plex").searchParams;
      const start = Number(params.get("X-Plex-Container-Start") ?? 0);
      const sizeParam = params.get("X-Plex-Container-Size");
      const size = sizeParam != null ? Number(sizeParam) : undefined;
      const titleFilter = params.get("title")?.toLowerCase();
      const source = listed[1] === "8"
        ? (titleFilter
          ? plexArtists.filter((item) => String((item as { title?: string }).title ?? "").toLowerCase().includes(titleFilter))
          : plexArtists)
        : listed[1] === "9" ? plexAlbums : plexTracks;
      const Metadata = listed[1] === "10"
        ? source.slice(start, start + (size ?? 2_000))
        : size !== undefined
          ? source.slice(start, start + size)
          : source.slice(0, 2_000);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ MediaContainer: { totalSize: source.length, Metadata } }));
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
    assert.equal(req.headers.authorization, `MediaBrowser Token="${JELLYFIN_KEY}"`);
    assert.equal((req.url ?? "").includes(JELLYFIN_KEY), false, "Jellyfin API key must never appear in URL");

    if (req.url === "/Users") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(jellyfinUsers));
      return;
    }

    if (req.url?.startsWith("/Items?Recursive=true&IncludeItemTypes=Audio")) {
      const params = new URL(req.url, "http://jf").searchParams;
      const startIndex = Number(params.get("StartIndex") ?? 0);
      const limit = Number(params.get("Limit") ?? jellyfinAudioItems.length);
      const page = Number.isFinite(limit) && limit >= 0
        ? jellyfinAudioItems.slice(startIndex, startIndex + limit)
        : jellyfinAudioItems.slice(startIndex);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Items: page, TotalRecordCount: jellyfinAudioItems.length }));
      return;
    }

    if (req.url?.startsWith("/Items?Recursive=true&IncludeItemTypes=Playlist")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        Items: mockJellyfinPlaylists.map(({ items: _, ...meta }) => meta),
      }));
      return;
    }

    if (req.url === "/Playlists" && req.method === "POST") {
      const payload = JSON.parse(body) as { Name: string; Ids: string[] };
      const createdId = `jf-pl-${++nextPlaylistId}`;
      mockJellyfinPlaylists.push({
        Id: createdId,
        Name: payload.Name,
        Overview: "",
        items: payload.Ids.map((id, idx) => ({ Id: id, PlaylistItemId: `${createdId}-e-${idx}` })),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Id: createdId }));
      return;
    }

    const jfPlaylistItems = /^\/Playlists\/([^/?]+)\/Items(?:\?(.*))?$/.exec(req.url ?? "");
    if (jfPlaylistItems) {
      const target = mockJellyfinPlaylists.find((p) => p.Id === decodeURIComponent(jfPlaylistItems[1]));
      if (!target) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ Items: target.items }));
        return;
      }
      if (req.method === "DELETE") {
        const entryIds = new Set((new URL(req.url!, "http://jf").searchParams.get("entryIds") ?? "").split(",").filter(Boolean));
        target.items = target.items.filter((item) => !entryIds.has(item.PlaylistItemId));
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST") {
        const ids = (new URL(req.url!, "http://jf").searchParams.get("ids") ?? "").split(",").filter(Boolean);
        target.items.push(...ids.map((id, idx) => ({ Id: id, PlaylistItemId: `${target.Id}-e-${++nextPlaylistId}-${idx}` })));
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const jfPlaylistMeta = /^\/Playlists\/([^/?]+)$/.exec(req.url ?? "");
    if (jfPlaylistMeta && req.method === "POST") {
      // Real Jellyfin rejects POST /Playlists/{id} for API keys (Guid.Empty != OwnerUserId).
      res.writeHead(403);
      res.end();
      return;
    }

    const jfItem = /^\/Items\/([^/?]+)(?:\?(.*))?$/.exec(req.url ?? "");
    if (jfItem) {
      const id = decodeURIComponent(jfItem[1]);
      const index = mockJellyfinPlaylists.findIndex((p) => p.Id === id);
      if (index === -1) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const { items: _, ...meta } = mockJellyfinPlaylists[index];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(meta));
        return;
      }
      if (req.method === "POST") {
        if (failNextJellyfinItemOverviewPost) {
          failNextJellyfinItemOverviewPost = false;
          res.writeHead(500);
          res.end();
          return;
        }
        const payload = JSON.parse(body) as { Overview?: string; Name?: string; Genres?: string[]; Tags?: string[] };
        if (payload.Overview !== undefined) mockJellyfinPlaylists[index].Overview = payload.Overview;
        if (payload.Name !== undefined) mockJellyfinPlaylists[index].Name = payload.Name;
        if (payload.Genres !== undefined) mockJellyfinPlaylists[index].Genres = payload.Genres;
        if (payload.Tags !== undefined) mockJellyfinPlaylists[index].Tags = payload.Tags;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        mockJellyfinPlaylists.splice(index, 1);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    if (req.url?.startsWith("/Items?")) {
      const params = new URL(req.url, "http://jf").searchParams;
      const startIndex = Number(params.get("StartIndex") ?? 0);
      const limitParam = params.get("Limit");
      const page = limitParam != null
        ? jellyfinAlbums.slice(startIndex, startIndex + Number(limitParam))
        : jellyfinAlbums.slice(0, 2_000);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Items: page, TotalRecordCount: jellyfinAlbums.length }));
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
  plexArtists = plexAlbums = plexTracks = jellyfinAlbums = jellyfinAudioItems = [];
  mockPlexPlaylists = [];
  mockJellyfinPlaylists = [];
  failingPlexRequest = null;
  onPlexRequest = null;
  failNextPlexPlaylistMetaPut = false;
  failNextJellyfinItemOverviewPost = false;
  for (const table of ["PlaylistTracks", "Playlists", "TrackFiles", "Recordings", "AlbumEditions", "Albums", "ArtistMetadata"]) {
    database.db.prepare(`DELETE FROM ${table}`).run();
  }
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
  assert.deepEqual(toldToJellyfin(), ["D:/Media/albums/AFROJACK/Album", "D:/Media/atmos/AFROJACK/Album", album(roots.video).replace(/\\/g, "/")]);

  plexRequests = [];
  await changes.tellMediaServers();
  assert.deepEqual(scannedByPlex(), [], "a folder is not scanned again without a new change");
});

test("an address typed without http in front reaches the server", async () => {
  const { checkMediaServer } = await import("./media-server-check.js");
  configModule.updateConfig("media_servers", { plex_url: ` ${plexUrl.replace("http://", "")}/ ` });
  assert.equal(configModule.getConfigSection("media_servers")!.plex_url, plexUrl);
  assert.notEqual((await checkMediaServer("plex")).status, "error");
});

test("a folder that Plex could not be told about is told again later", async (t) => {
  const roots = await libraryRoots();
  const later: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, delay?: number) => {
    if (delay === 10 * 60_000) later.push(fn);
    return realSetTimeout(fn, delay);
  }) as typeof setTimeout);
  configModule.updateConfig("media_servers", { plex_url: "http://127.0.0.1:9" });
  changes.libraryFoldersChanged(path.join(roots.music, "AFROJACK", "Album"));
  try {
    await changes.flushMediaServerNotifications();
  } finally {
    configModule.updateConfig("media_servers", { plex_url: plexUrl });
  }
  assert.deepEqual([scannedByPlex(), later.length], [[], 1]);

  later[0]();
  await changes.tellMediaServers();
  assert.deepEqual(scannedByPlex(), [["1", "/music/AFROJACK/Album"]]);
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
  await withAlbumFolders([path.dirname(source), path.dirname(clip)], { role: "import", commandId: 0 }, () =>
    (OrganizerService as unknown as { placeVideo(from: string, to: string): Promise<void> }).placeVideo(source, clip));
  assert.equal(fs.existsSync(clip), true);
  await changes.tellMediaServers();
  assert.deepEqual(scannedByPlex(), [["7", "/clips/AFROJACK/Album"]]);
});

test("new music videos refresh the matching Plex artist once per batch without hitting substring or wrong-MBID artists", async () => {
  const roots = await libraryRoots();
  void roots;
  plexArtists = [
    { ratingKey: "101", title: "Air", guid: "mbid://11111111-1111-1111-1111-111111111111", Guid: [] },
    { ratingKey: "102", title: "Air", guid: "mbid://22222222-2222-2222-2222-222222222222", Guid: [] },
    { ratingKey: "103", title: "Airborne", guid: "mbid://33333333-3333-3333-3333-333333333333", Guid: [] },
    { ratingKey: "104", title: "Bakermat", guid: "local://104", Guid: [] },
  ];
  plexRequests = [];

  changes.libraryVideoArtistChanged({ name: "Air", mbid: "11111111-1111-1111-1111-111111111111" });
  changes.libraryVideoArtistChanged({ name: "Air", mbid: "11111111-1111-1111-1111-111111111111" });
  changes.libraryVideoArtistChanged({ name: "Bakermat", mbid: null });
  changes.libraryVideoArtistChanged({ name: "Airborne", mbid: "99999999-9999-9999-9999-999999999999" });

  await changes.tellMediaServers();

  assert.deepEqual(
    changesInPlex(),
    [
      "/library/metadata/101/refresh",
      "/library/metadata/104/refresh",
    ],
  );
  const titleLookups = plexRequests
    .filter((req) => req.url.startsWith("/library/sections/1/all?type=8"))
    .map((req) => new URL(req.url, plexUrl).searchParams.get("title"));
  assert.deepEqual(titleLookups, ["Air", "Bakermat", "Airborne"]);
  assert.deepEqual(scannedByPlex(), []);

  plexRequests = [];
  await changes.tellMediaServers();
  assert.deepEqual(changesInPlex(), [], "artist refresh is not repeated without a new video");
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
    { Id: "wrong", Name: "Making Movies (Deluxe)", Path: "D:\\Media\\albums\\Dire\\Deluxe", ProviderIds: { MusicBrainzAlbum: COMPILATION } },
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
    repairableCount: 0,
    report: {
      albums: 0,
      split: [],
      splitTotal: 0,
      misidentified: [],
      misidentifiedTotal: 0,
      mixed: [],
      mixedTotal: 0,
      fixed: 0,
      errors: [],
      errorsTotal: 0,
    },
  });
});

test("Plex playlist sync chunks creates, skips unindexed tracks, stays idempotent, updates, and deletes only managed playlists", async () => {
  const roots = await libraryRoots();
  const { syncPlaylistsToMediaServer, playlistSyncMarker } = await import("./playlist-sync.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const spatial = db.prepare("SELECT id FROM Libraries WHERE name = 'Spatial'").get() as { id: number };
  db.prepare("UPDATE Libraries SET enabled = 1").run();

  const filePaths: string[] = [];
  for (let i = 1; i <= 105; i++) {
    const rec = db.prepare("INSERT INTO Recordings (mbid, title) VALUES (?, ?) RETURNING id").get(id(String(i % 10)).slice(0, 30) + String(i).padStart(6, "0"), `Song ${i}`) as { id: number };
    const stereoPath = path.join(roots.music, "Artist", "Album", `${i}.flac`);
    const spatialPath = path.join(roots.spatial, "Artist", "Album", `${i}.m4a`);
    db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
      VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(rec.id, stereo.id, stereoPath);
    db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
      VALUES (?, ?, 'spatial', ?, 'x', 'spatial', 'x', 'm4a', 'track', 'audio')`).run(rec.id, spatial.id, spatialPath);
    filePaths.push(stereoPath);
    plexTracks.push(plexTrack("1", "10", `Artist/Album/${i}.flac`));
  }
  const missingRec = db.prepare("INSERT INTO Recordings (mbid, title) VALUES ('missing-rec-mbid', 'Missing') RETURNING id").get() as { id: number };
  const missingPath = path.join(roots.music, "Artist", "Unindexed", "missing.flac");
  db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(missingRec.id, stereo.id, missingPath);

  const pl = db.prepare(`INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'pl-1', 'Favorites') RETURNING id`).get() as { id: number };
  const insertPt = db.prepare("INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id) VALUES (?, ?, ?, 'T', 'A', 'ap', 'Alb', 180, ?)");
  const recIds = db.prepare("SELECT id FROM Recordings WHERE mbid <> 'missing-rec-mbid' ORDER BY id").pluck().all() as number[];
  recIds.forEach((recId, idx) => insertPt.run(pl.id, idx + 1, `pt-${idx}`, recId));
  insertPt.run(pl.id, 106, "pt-missing", missingRec.id);

  // A user's playlist, one of a user with the name ours will get, and one another Discogenius made.
  mockPlexPlaylists.push(
    { ratingKey: "user-1", title: "My Own List", summary: "Hand-made", smart: false, items: ["u1"] },
    { ratingKey: "user-2", title: "Favorites (TIDAL)", summary: "", smart: false, items: ["u2"] },
    { ratingKey: "other-1", title: "Old (tidal)", summary: playlistSyncMarker({ provider: "tidal", category: "playlist", listId: "old" }), smart: false, items: ["s1"] },
  );

  const created = await syncPlaylistsToMediaServer("plex");
  assert.deepEqual(created, { server: "plex", created: 1, updated: 0, unchanged: 0, deleted: 0, skippedTracks: 1, errors: [] });
  const synced = mockPlexPlaylists.find((p) => p.summary === playlistSyncMarker({ provider: "tidal", category: "playlist", listId: "pl-1" }))!;
  assert.equal(synced.title, "Favorites (TIDAL)");
  assert.equal(synced.items.length, 105);
  assert.equal(synced.items[0], "Artist/Album/1.flac", "stereo file is preferred over spatial");
  assert.ok(mockPlexPlaylists.some((p) => p.ratingKey === "user-1"), "user playlist is never deleted");
  assert.deepEqual(mockPlexPlaylists.find((p) => p.ratingKey === "user-2")?.items, ["u2"], "a playlist of the same name is not taken over");
  assert.ok(mockPlexPlaylists.some((p) => p.ratingKey === "other-1"), "the playlist of another installation stays");
  assert.ok(scannedByPlex().some(([section, scanned]) => section === "1" && scanned === "/music/Artist/Unindexed"));

  // Second run is a zero-write no-op for playlists (only targeted scan for the still-unindexed track folder).
  plexRequests = [];
  const unchanged = await syncPlaylistsToMediaServer("plex");
  assert.equal(unchanged.unchanged, 1);
  assert.equal(changesInPlex().length, 0);

  // Renaming and reordering updates in place.
  db.prepare("UPDATE Playlists SET title = 'Top Picks' WHERE id = ?").run(pl.id);
  db.prepare("UPDATE PlaylistTracks SET position = 999 WHERE playlist_id = ? AND position = 1").run(pl.id);
  const updated = await syncPlaylistsToMediaServer("plex");
  assert.equal(updated.updated, 1);
  assert.equal(synced.title, "Top Picks (TIDAL)");
  assert.equal(synced.items[104], "Artist/Album/1.flac");

  // Unfollowing deletes the managed playlist on next sync while keeping the user playlist.
  db.prepare("DELETE FROM Playlists WHERE id = ?").run(pl.id);
  const deleted = await syncPlaylistsToMediaServer("plex");
  assert.equal(deleted.deleted, 1);
  assert.deepEqual(mockPlexPlaylists.map((p) => p.ratingKey), ["user-1", "user-2", "other-1"]);
});

test("Jellyfin playlist sync creates with chunks and overview marker, stays idempotent, updates, and deletes stale playlists", async () => {
  const roots = await libraryRoots();
  const { syncMediaServerPlaylists, playlistSyncMarker, describePlaylistSyncReport } = await import("./playlist-sync.js");
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { handleSyncMediaServerPlaylists } = await import("../commands/handlers/maintenance-handlers.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  const pl = db.prepare("INSERT INTO Playlists (provider, category, list_id, title) VALUES ('deezer', 'mix', 'm-1', 'Morning') RETURNING id").get() as { id: number };
  const insertPt = db.prepare("INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id) VALUES (?, ?, ?, 'T', 'A', 'ap', 'Alb', 180, ?)");

  for (let i = 1; i <= 102; i++) {
    const rec = db.prepare("INSERT INTO Recordings (mbid, title) VALUES (?, ?) RETURNING id").get(`jf-rec-${i}`, `Track ${i}`) as { id: number };
    const localPath = path.join(roots.music, "Artist", "JF", `${i}.flac`);
    db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
      VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(rec.id, stereo.id, localPath);
    insertPt.run(pl.id, i, `jf-pt-${i}`, rec.id);
    jellyfinAudioItems.push({ Id: `jf-audio-${i}`, Path: `D:\\Media\\albums\\Artist\\JF\\${i}.flac` });
  }
  const missingRec = db.prepare("INSERT INTO Recordings (mbid, title) VALUES ('jf-missing', 'Missing') RETURNING id").get() as { id: number };
  db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(missingRec.id, stereo.id, path.join(roots.music, "Artist", "MissingJF", "x.flac"));
  insertPt.run(pl.id, 103, "jf-pt-missing", missingRec.id);

  mockJellyfinPlaylists.push(
    { Id: "jf-user-1", Name: "Personal", Overview: "", items: [{ Id: "a1", PlaylistItemId: "e1" }] },
    { Id: "jf-other-1", Name: "Old (deezer)", Overview: playlistSyncMarker({ provider: "deezer", category: "mix", listId: "old" }), items: [] },
  );

  const [report] = await syncMediaServerPlaylists("jellyfin");
  assert.deepEqual(report, { server: "jellyfin", created: 1, updated: 0, unchanged: 0, deleted: 0, skippedTracks: 1, errors: [] });
  const createdCall = jellyfinRequests.find((r) => r.method === "POST" && r.url === "/Playlists");
  assert.equal(JSON.parse(createdCall!.body).UserId, "jf-admin");
  const synced = mockJellyfinPlaylists.find((p) => p.Overview === playlistSyncMarker({ provider: "deezer", category: "mix", listId: "m-1" }))!;
  assert.equal(synced.items.length, 102);
  assert.ok(toldToJellyfin().includes("D:/Media/albums/Artist/MissingJF"));
  assert.ok(mockJellyfinPlaylists.some((p) => p.Id === "jf-user-1"));
  assert.ok(mockJellyfinPlaylists.some((p) => p.Id === "jf-other-1"), "the playlist of another installation stays");

  // Second run makes zero playlist write calls (only notifies Jellyfin about the still-unindexed folder).
  jellyfinRequests = [];
  const [unchanged] = await syncMediaServerPlaylists("jellyfin");
  assert.equal(unchanged.unchanged, 1);
  assert.deepEqual(
    jellyfinRequests.filter((r) => r.method !== "GET" && r.url !== "/Library/Media/Updated"),
    [],
  );

  // Update name and track list.
  db.prepare("UPDATE Playlists SET title = 'Evening' WHERE id = ?").run(pl.id);
  db.prepare("DELETE FROM PlaylistTracks WHERE playlist_id = ? AND position = 102").run(pl.id);
  const commandId = CommandQueueManager.push("SyncMediaServerPlaylists", { server: "jellyfin" }, "jellyfin");
  let description = "";
  await handleSyncMediaServerPlaylists(CommandQueueManager.get(commandId) as any, {
    updateCommandDescription: (_job: unknown, patch: { description?: string }) => {
      if (patch.description) description = patch.description;
    },
  } as any);
  assert.equal(synced.Name, "Evening (Deezer)");
  assert.equal(synced.items.length, 101);
  assert.equal(description, describePlaylistSyncReport([{ server: "jellyfin", created: 0, updated: 1, unchanged: 0, deleted: 0, skippedTracks: 1, errors: [] }]));
});

test("Jellyfin playlist rename uses POST /Items/{id} preserving existing metadata fields", async () => {
  const roots = await libraryRoots();
  const { syncPlaylistsToMediaServer, playlistSyncMarker } = await import("./playlist-sync.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare("UPDATE Libraries SET enabled = 1").run();

  const rec = db.prepare("INSERT INTO Recordings (mbid, title) VALUES ('jf-rename-rec', 'Song') RETURNING id").get() as { id: number };
  db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(rec.id, stereo.id, path.join(roots.music, "Artist", "Rename", "1.flac"));
  jellyfinAudioItems = [{ Id: "jf-rename-a1", Path: "D:\\Media\\albums\\Artist\\Rename\\1.flac" }];

  const pl = db.prepare("INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'rename-1', 'New Name') RETURNING id").get() as { id: number };
  db.prepare("INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id) VALUES (?, 1, 'rp-1', 'Song', 'A', 'ap', 'Alb', 180, ?)").run(pl.id, rec.id);

  const marker = playlistSyncMarker({ provider: "tidal", category: "playlist", listId: "rename-1" });
  mockJellyfinPlaylists.push({
    Id: "jf-rename-pl",
    Name: "Old Name (TIDAL)",
    Overview: marker,
    Genres: ["Rock"],
    Tags: ["curated"],
    items: [{ Id: "jf-rename-a1", PlaylistItemId: "e-1" }],
  });

  const report = await syncPlaylistsToMediaServer("jellyfin");
  assert.equal(report.updated, 1);
  assert.deepEqual(report.errors, []);
  const postPlaylistCalls = jellyfinRequests.filter((r) => r.method === "POST" && r.url === "/Playlists/jf-rename-pl");
  assert.deepEqual(postPlaylistCalls, []);
  const postItem = jellyfinRequests.find((r) => r.method === "POST" && r.url === "/Items/jf-rename-pl");
  assert.ok(postItem);
  const body = JSON.parse(postItem!.body) as { Name?: string; Overview?: string; Genres?: string[]; Tags?: string[] };
  assert.equal(body.Name, "New Name (TIDAL)");
  assert.equal(body.Overview, marker);
  assert.deepEqual(body.Genres, ["Rock"]);
  assert.deepEqual(body.Tags, ["curated"]);
});

test("Jellyfin listAudioItems paginates with StartIndex and Limit until all records are loaded", async () => {
  const { JellyfinClient } = await import("./jellyfin-client.js");
  const total = 4_001;
  jellyfinAudioItems = Array.from({ length: total }, (_, idx) => ({
    Id: `audio-${idx}`,
    Path: `D:\\Media\\albums\\Artist\\Album\\${idx}.flac`,
  }));

  const client = new JellyfinClient(jellyfinUrl, JELLYFIN_KEY);
  const items = await client.listAudioItems();
  assert.equal(items.length, total);
  assert.equal(items[0].id, "audio-0");
  assert.equal(items[total - 1].id, `audio-${total - 1}`);

  const audioRequests = jellyfinRequests
    .filter((r) => r.method === "GET" && r.url.startsWith("/Items?Recursive=true&IncludeItemTypes=Audio"))
    .map((r) => {
      const p = new URL(r.url, "http://jf").searchParams;
      return { start: p.get("StartIndex"), limit: p.get("Limit") };
    });
  assert.deepEqual(audioRequests, [
    { start: "0", limit: "2000" },
    { start: "2000", limit: "2000" },
    { start: "4000", limit: "2000" },
  ]);

  // Exact page multiple stops using TotalRecordCount without an extra empty fetch.
  jellyfinRequests = [];
  jellyfinAudioItems = jellyfinAudioItems.slice(0, 2_000);
  const exact = await client.listAudioItems();
  assert.equal(exact.length, 2_000);
  assert.equal(
    jellyfinRequests.filter((r) => r.method === "GET" && r.url.startsWith("/Items?Recursive=true&IncludeItemTypes=Audio")).length,
    1,
  );
});

test("playlist sync recovers from failed marker writes, deletes duplicate managed playlists, ignores recycle bin paths, and resolves coverage-unit siblings", async () => {
  const roots = await libraryRoots();
  const { syncPlaylistsToMediaServer, loadFollowedPlaylistFiles, playlistSyncMarker } = await import("./playlist-sync.js");
  const { RECYCLE_BIN_DIR_NAME } = await import("../mediafiles/recycle-bin.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare("UPDATE Libraries SET enabled = 1").run();

  // Two recordings of the same song sharing an ISRC: playlist references recA, disk owns recB.
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, 'Shared Artist')").run(id("a"));
  const recA = db.prepare("INSERT INTO Recordings (mbid, artist_metadata_id, title, length_ms, isrcs) VALUES (?, 1, 'Echoes', 200000, ?) RETURNING id")
    .get(id("b"), JSON.stringify(["GBAAA0000001"])) as { id: number };
  const recB = db.prepare("INSERT INTO Recordings (mbid, artist_metadata_id, title, length_ms, isrcs) VALUES (?, 1, 'Echoes', 200500, ?) RETURNING id")
    .get(id("c"), JSON.stringify(["GBAAA0000001"])) as { id: number };
  const realFile = path.join(roots.music, "Shared Artist", "Echoes", "01.flac");
  const recycledFile = path.join(roots.music, RECYCLE_BIN_DIR_NAME, "2026-01-01", "Shared Artist", "Echoes", "01.flac");
  // Recycled file has a lower id and must NOT shadow the real on-disk file.
  db.prepare(`INSERT INTO TrackFiles (recording_id, artist_metadata_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, 1, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(recB.id, stereo.id, recycledFile);
  db.prepare(`INSERT INTO TrackFiles (recording_id, artist_metadata_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, 1, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(recB.id, stereo.id, realFile);

  const pl = db.prepare("INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'cov-1', 'Coverage List') RETURNING id").get() as { id: number };
  db.prepare("INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id) VALUES (?, 1, 'cp-1', 'Echoes', 'Shared Artist', 'ap', 'Alb', 200, ?)").run(pl.id, recA.id);

  const loaded = loadFollowedPlaylistFiles();
  assert.deepEqual(loaded[0].filePaths, [realFile]);

  // Both servers only see the recycled copy? It is ignored. When real copy is present, it is used.
  plexTracks = [
    plexTrack("1", "10", `${RECYCLE_BIN_DIR_NAME}/2026-01-01/Shared Artist/Echoes/01.flac`),
    plexTrack("1", "10", "Shared Artist/Echoes/01.flac"),
  ];
  jellyfinAudioItems = [
    { Id: "jf-recycled", Path: `D:\\Media\\albums\\${RECYCLE_BIN_DIR_NAME}\\2026-01-01\\Shared Artist\\Echoes\\01.flac` },
    { Id: "jf-real", Path: "D:\\Media\\albums\\Shared Artist\\Echoes\\01.flac" },
  ];

  // Fail marker write on first attempt on both Plex and Jellyfin -> retry adopts the unmarked playlist instead of duplicating it.
  failNextPlexPlaylistMetaPut = true;
  const plexFirst = await syncPlaylistsToMediaServer("plex");
  assert.equal(plexFirst.errors.length, 1);
  assert.equal(mockPlexPlaylists.length, 1);
  const plexSecond = await syncPlaylistsToMediaServer("plex");
  assert.deepEqual(plexSecond.errors, []);
  assert.equal(mockPlexPlaylists.length, 1);
  assert.equal(plexSecond.created, 0);
  assert.equal(plexSecond.updated, 1);
  const marker = playlistSyncMarker({ provider: "tidal", category: "playlist", listId: "cov-1" });
  assert.equal(mockPlexPlaylists[0].summary, marker);
  assert.deepEqual(mockPlexPlaylists[0].items, ["Shared Artist/Echoes/01.flac"]);

  // Duplicate managed playlists with the same marker are deduplicated.
  mockPlexPlaylists.push({ ratingKey: "plex-dup", title: "Coverage List (TIDAL)", summary: marker, smart: false, items: [] });
  const plexDedup = await syncPlaylistsToMediaServer("plex");
  assert.equal(plexDedup.deleted, 1);
  assert.equal(mockPlexPlaylists.length, 1);

  failNextJellyfinItemOverviewPost = true;
  const jfFirst = await syncPlaylistsToMediaServer("jellyfin");
  assert.equal(jfFirst.errors.length, 1);
  assert.equal(mockJellyfinPlaylists.length, 1);
  const jfSecond = await syncPlaylistsToMediaServer("jellyfin");
  assert.deepEqual(jfSecond.errors, []);
  assert.equal(mockJellyfinPlaylists.length, 1);
  assert.equal(jfSecond.created, 0);
  assert.equal(jfSecond.updated, 1);
  assert.equal(mockJellyfinPlaylists[0].Overview, marker);
  assert.deepEqual(mockJellyfinPlaylists[0].items.map((item) => item.Id), ["jf-real"]);

  mockJellyfinPlaylists.push({ Id: "jf-dup", Name: "Coverage List (TIDAL)", Overview: marker, items: [] });
  const jfDedup = await syncPlaylistsToMediaServer("jellyfin");
  assert.equal(jfDedup.deleted, 1);
  assert.equal(mockJellyfinPlaylists.length, 1);
});

test("reconcile excludes missing files, recycle bin paths, and disabled roots; Jellyfin matches multi-disc albums and same-RG editions", async () => {
  await seedLibrary();
  const roots = await libraryRoots();
  const { RECYCLE_BIN_DIR_NAME } = await import("../mediafiles/recycle-bin.js");
  const { mediaServerFolders } = await import("./media-server-paths.js");
  const { db } = database;

  // Missing file on another edition must NOT cause false mixed album reporting.
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, file_path, relative_path, library_root, filename, extension, file_type, quality, missing_since)
    VALUES (1, 10, 21, ?, 'Dire/Standard/missing.flac', 'music', 'missing.flac', 'flac', 'track', 'LOSSLESS', '2026-01-01T00:00:00Z')
  `).run(path.join(roots.music, "Dire/Standard/missing.flac"));

  // Multi-disc album under Disc 1 / Disc 2 subfolders.
  db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES (23, ?, 10, ?, ?, 'Making Movies Multi')").run(id("7"), ALBUM, DIRE);
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, file_path, relative_path, library_root, filename, extension, file_type, quality)
    VALUES (1, 10, 23, ?, 'Dire/Multi/Disc 1/1.flac', 'music', '1.flac', 'flac', 'track', 'LOSSLESS'),
           (1, 10, 23, ?, 'Dire/Multi/Disc 2/1.flac', 'music', '1.flac', 'flac', 'track', 'LOSSLESS')
  `).run(
    path.join(roots.music, "Dire/Multi/Disc 1/1.flac"),
    path.join(roots.music, "Dire/Multi/Disc 2/1.flac"),
  );

  // Recycled file must be ignored by reconcile.
  db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, file_path, relative_path, library_root, filename, extension, file_type, quality)
    VALUES (1, 10, 21, ?, 'recycle/1.flac', 'music', '1.flac', 'flac', 'track', 'LOSSLESS')
  `).run(path.join(roots.music, RECYCLE_BIN_DIR_NAME, "2026-01-01", "Dire/Standard/1.flac"));

  jellyfinAlbums = [
    // Exact edition match with no mixed warning because missing_since row is excluded.
    { Id: "std-ok", Name: "Making Movies", Path: "D:\\Media\\albums\\Dire\\Standard", ProviderIds: { MusicBrainzAlbum: STANDARD } },
    // Multi-disc album matched via ancestor folder; Deluxe MBID is same release_group (isEditionOf).
    { Id: "multi-ok", Name: "Making Movies Multi", Path: "D:\\Media\\albums\\Dire\\Multi", ProviderIds: { MusicBrainzAlbum: DELUXE } },
    // Recycled album must be skipped.
    { Id: "recycled", Name: "Recycled", Path: `D:\\Media\\albums\\${RECYCLE_BIN_DIR_NAME}\\2026-01-01\\Dire\\Standard`, ProviderIds: { MusicBrainzAlbum: id("9") } },
    // Disabled spatial root must be ignored.
    { Id: "spatial-disabled", Name: "Atmos Album", Path: "D:\\Media\\atmos\\Dire\\Standard", ProviderIds: { MusicBrainzAlbum: id("9") } },
  ];

  db.prepare("UPDATE Libraries SET enabled = 0 WHERE name IN ('Spatial', 'Video')").run();
  assert.deepEqual(mediaServerFolders("plex", { enabledOnly: true }).map((f) => f.key), ["music"]);
  assert.deepEqual(mediaServerFolders("jellyfin", { enabledOnly: true }).map((f) => f.key), ["music"]);

  const report = await reconcile.compareWithServer("jellyfin", true);
  assert.equal(report.albums, 2);
  assert.deepEqual(report.mixed, []);
  assert.deepEqual(report.misidentified, []);
  assert.equal(jellyfinRequests.filter((r) => r.method === "POST").length, 0);
});

test("folder-mapping comparablePath, isInside, and toLocalFolder agree on POSIX case sensitivity", () => {
  const posixFolders = [{ key: "music" as const, local: "/music", remote: "/media" }];
  assert.notEqual(comparablePath("/music/Artist/01.flac"), comparablePath("/music/artist/01.flac"));
  assert.equal(isInside("/media/Artist/Album", "/media"), true);
  assert.equal(isInside("/Media/Artist/Album", "/media"), false);
  assert.equal(toLocalFolder("/media/Artist/Album", posixFolders), "/music/Artist/Album");
  assert.equal(toLocalFolder("/Media/Artist/Album", posixFolders), null);
  assert.equal(isInside("/anything", ""), false);
  assert.equal(comparablePath("D:\\Media\\Albums\\Track.flac"), "d:/media/albums/track.flac");
});

test("media server playlists-sync routes report status and queue SyncMediaServerPlaylists per server", async () => {
  const express = (await import("express")).default;
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { handleSyncMediaServerPlaylists } = await import("../commands/handlers/maintenance-handlers.js");
  database.db.prepare("DELETE FROM Commands WHERE name = 'SyncMediaServerPlaylists'").run();

  const app = express().use(express.json()).use("/config", (await import("../../routes/v1/config.js")).default);
  const server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/config/media-servers`;
  try {
    assert.equal((await fetch(`${baseUrl}/kodi/playlists-sync`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/kodi/playlists-sync`, { method: "POST" })).status, 404);

    const beforePlex = await fetch(`${baseUrl}/plex/playlists-sync`);
    assert.equal(beforePlex.status, 200);
    assert.deepEqual(await beforePlex.json(), { status: "never", message: "" });

    const queued = await fetch(`${baseUrl}/plex/playlists-sync`, { method: "POST" });
    assert.equal(queued.status, 202);
    assert.deepEqual(await queued.json(), { status: "running", message: "Waiting to start" });

    const beforeJellyfin = await fetch(`${baseUrl}/jellyfin/playlists-sync`);
    assert.equal(beforeJellyfin.status, 200);
    assert.deepEqual(await beforeJellyfin.json(), { status: "never", message: "" });

    const row = database.db.prepare(
      "SELECT id FROM Commands WHERE name = 'SyncMediaServerPlaylists' AND ref_id = 'plex' ORDER BY id DESC LIMIT 1",
    ).get() as { id: number } | undefined;
    assert.ok(row, "SyncMediaServerPlaylists command should be queued for plex");

    await handleSyncMediaServerPlaylists(CommandQueueManager.get(row.id) as any, {
      updateCommandDescription: (job: { id: number }, { description }: { description?: string }) =>
        CommandQueueManager.updateState(job.id, { payloadPatch: { description } }),
    } as any);
    CommandQueueManager.complete(row.id);

    const afterPlex = await fetch(`${baseUrl}/plex/playlists-sync`);
    assert.equal(afterPlex.status, 200);
    assert.deepEqual(await afterPlex.json(), {
      status: "done",
      message: "Plex: 0 created, 0 updated, 0 deleted, 0 unchanged",
    });
  } finally {
    database.db.prepare("DELETE FROM Commands WHERE name = 'SyncMediaServerPlaylists'").run();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Plex listArtists/listAlbums and Jellyfin listAlbums paginate in 2000-item chunks", async () => {
  const { PlexClient } = await import("./plex-client.js");
  const { JellyfinClient } = await import("./jellyfin-client.js");

  const total = 4_001;
  plexArtists = Array.from({ length: total }, (_, idx) => plexItem(`ar-${idx}`, `Artist ${idx}`, "plex://artist/a"));
  plexAlbums = Array.from({ length: total }, (_, idx) => plexItem(`al-${idx}`, `Album ${idx}`, "plex://album/a"));

  const plex = new PlexClient(plexUrl, PLEX_TOKEN);
  const artists = await plex.listArtists("1");
  assert.equal(artists.length, total);
  assert.equal(artists[0].ratingKey, "ar-0");
  assert.equal(artists[total - 1].ratingKey, `ar-${total - 1}`);

  const artistPages = plexRequests
    .filter((r) => r.url.startsWith("/library/sections/1/all?type=8"))
    .map((r) => {
      const p = new URL(r.url, plexUrl).searchParams;
      return { start: p.get("X-Plex-Container-Start"), size: p.get("X-Plex-Container-Size") };
    });
  assert.deepEqual(artistPages, [
    { start: "0", size: "2000" },
    { start: "2000", size: "2000" },
    { start: "4000", size: "2000" },
  ]);

  plexRequests = [];
  const albums = await plex.listAlbums("1");
  assert.equal(albums.length, total);
  assert.equal(albums[total - 1].ratingKey, `al-${total - 1}`);
  assert.equal(plexRequests.filter((r) => r.url.startsWith("/library/sections/1/all?type=9")).length, 3);

  // Exact page multiple stops via totalSize without an extra request.
  plexRequests = [];
  plexAlbums = plexAlbums.slice(0, 2_000);
  const exactPlex = await plex.listAlbums("1");
  assert.equal(exactPlex.length, 2_000);
  assert.equal(plexRequests.filter((r) => r.url.startsWith("/library/sections/1/all?type=9")).length, 1);

  jellyfinAlbums = Array.from({ length: total }, (_, idx) => ({
    Id: `jf-al-${idx}`,
    Name: `Album ${idx}`,
    Path: `D:\\Media\\albums\\A\\${idx}`,
    ProviderIds: {},
  }));
  const jellyfin = new JellyfinClient(jellyfinUrl, JELLYFIN_KEY);
  const jfAlbums = await jellyfin.listAlbums();
  assert.equal(jfAlbums.length, total);
  assert.equal(jfAlbums[0].id, "jf-al-0");
  assert.equal(jfAlbums[total - 1].id, `jf-al-${total - 1}`);

  const jfAlbumPages = jellyfinRequests
    .filter((r) => r.url.includes("IncludeItemTypes=MusicAlbum"))
    .map((r) => {
      const p = new URL(r.url, "http://jf").searchParams;
      return { start: p.get("StartIndex"), limit: p.get("Limit") };
    });
  assert.deepEqual(jfAlbumPages, [
    { start: "0", limit: "2000" },
    { start: "2000", limit: "2000" },
    { start: "4000", limit: "2000" },
  ]);

  jellyfinRequests = [];
  jellyfinAlbums = jellyfinAlbums.slice(0, 2_000);
  const exactJf = await jellyfin.listAlbums();
  assert.equal(exactJf.length, 2_000);
  assert.equal(jellyfinRequests.filter((r) => r.url.includes("IncludeItemTypes=MusicAlbum")).length, 1);
});

test("editionReleaseGroups loads edition->release-group map in one read and dead isEditionOf is removed", async () => {
  await seedLibrary();
  const { READ_QUERIES } = await import("../database/read-queries.js");
  const identifiedModule = await import("./identified-files.js");
  assert.equal("isEditionOf" in READ_QUERIES, false, "dead isEditionOf must be removed from READ_QUERIES");
  assert.equal("isEditionOf" in identifiedModule, false, "dead isEditionOf must be removed from identified-files");
  assert.equal("editionReleaseGroups" in READ_QUERIES, true, "editionReleaseGroups must be registered in READ_QUERIES");

  // Uppercase stored MBIDs still map to lowercase keys and values.
  const upperEdition = id("8").toUpperCase();
  database.db.prepare(
    "INSERT INTO AlbumEditions (id, mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES (29, ?, 10, ?, ?, 'Upper')",
  ).run(upperEdition, ALBUM.toUpperCase(), DIRE);

  const map = READ_QUERIES.editionReleaseGroups();
  assert.equal(map.get(STANDARD), ALBUM);
  assert.equal(map.get(DELUXE), ALBUM);
  assert.equal(map.get(upperEdition.toLowerCase()), ALBUM);
});

test("reconcile and playlist sync thread cancellation, monotonic progress, yields, and ReconcileMediaServers is not retry-safe", async () => {
  await seedLibrary();
  const { CommandNames } = await import("../commands/command-names.js");
  const { isInfrastructureRetrySafe, resolveInfrastructureMaxAttempts } = await import("../commands/command-liveness-policy.js");
  assert.equal(isInfrastructureRetrySafe(CommandNames.ReconcileMediaServers), false);
  assert.equal(resolveInfrastructureMaxAttempts(CommandNames.ReconcileMediaServers, 3), 1);

  plexArtists = [plexItem("101", "Dire Straits", "plex://artist/a", DIRE)];
  plexAlbums = [plexItem("201", "Making Movies", "local://1"), plexItem("202", "Making Movies (Deluxe)", "local://2")];
  plexTracks = [
    plexTrack("101", "201", "Dire/Standard/1.flac"),
    plexTrack("101", "202", "Dire/Deluxe/1.flac"),
  ];

  // Monotonic progress + yieldToEventLoop during compare.
  const plexProgress: number[] = [];
  let plexYields = 0;
  await reconcile.compareWithServer("plex", false, {
    onProgress: (pct) => plexProgress.push(pct),
    yieldToEventLoop: async () => { plexYields += 1; },
  });
  assert.ok(plexProgress.length >= 3, `expected >= 3 progress updates, got ${plexProgress.length}`);
  assert.ok(plexYields >= 1, "expected at least one event-loop yield");
  for (let i = 1; i < plexProgress.length; i++) {
    assert.ok(plexProgress[i] >= plexProgress[i - 1], `progress went backwards: ${plexProgress[i - 1]} -> ${plexProgress[i]}`);
  }

  // Cancel stops mutating Plex repair immediately before touching the second album.
  plexRequests = [];
  let cancelPlex = false;
  await assert.rejects(
    () => reconcile.compareWithServer("plex", true, {
      isCancelled: () => cancelPlex,
      onProgress: (_pct, description) => {
        if (description.includes("album") && changesInPlex().length > 0) cancelPlex = true;
      },
      yieldToEventLoop: async () => {
        if (changesInPlex().length > 0) cancelPlex = true;
      },
    }),
    /cancel/i,
  );
  assert.equal(
    changesInPlex().some((url) => url.includes("/library/metadata/202/match")),
    false,
    "cancelled repair must not mutate remaining albums",
  );

  // Cancel stops Jellyfin repair immediately before touching the second album.
  jellyfinAlbums = [
    { Id: "jf-1", Name: "Making Movies", Path: "D:\\Media\\albums\\Dire\\Standard", ProviderIds: { MusicBrainzAlbum: COMPILATION } },
    { Id: "jf-2", Name: "Making Movies (Deluxe)", Path: "D:\\Media\\albums\\Dire\\Deluxe", ProviderIds: { MusicBrainzAlbum: COMPILATION } },
  ];
  jellyfinRequests = [];
  let jfCancelled = false;
  await assert.rejects(
    () => reconcile.compareWithServer("jellyfin", true, {
      isCancelled: () => jfCancelled,
      onProgress: () => {
        if (jellyfinRequests.some((r) => r.method === "POST")) jfCancelled = true;
      },
    }),
    /cancel/i,
  );
  assert.equal(jellyfinRequests.filter((r) => r.method === "POST").length, 1);

  // Playlist sync reports monotonic progress and stops immediately on cancel.
  const roots = await libraryRoots();
  const { syncMediaServerPlaylists } = await import("./playlist-sync.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare("UPDATE Libraries SET enabled = 1").run();
  const rec1 = db.prepare("INSERT INTO Recordings (mbid, title) VALUES ('ps-rec-1', 'S1') RETURNING id").get() as { id: number };
  db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio')`).run(rec1.id, stereo.id, path.join(roots.music, "Dire/PlaylistSync/1.flac"));
  plexTracks.push(plexTrack("101", "201", "Dire/PlaylistSync/1.flac"));
  const pl1 = db.prepare("INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'p-1', 'List 1') RETURNING id").get() as { id: number };
  const pl2 = db.prepare("INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'p-2', 'List 2') RETURNING id").get() as { id: number };
  const insertPt = db.prepare("INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id) VALUES (?, 1, ?, 'T', 'A', 'ap', 'Alb', 180, ?)");
  insertPt.run(pl1.id, "pt-1", rec1.id);
  insertPt.run(pl2.id, "pt-2", rec1.id);

  const syncProgress: number[] = [];
  let syncYields = 0;
  await syncMediaServerPlaylists("plex", {
    onProgress: (pct) => syncProgress.push(pct),
    yieldToEventLoop: async () => { syncYields += 1; },
  });
  assert.ok(syncProgress.length >= 3, `expected >= 3 playlist sync progress updates, got ${syncProgress.length}`);
  assert.ok(syncYields >= 1);
  for (let i = 1; i < syncProgress.length; i++) {
    assert.ok(syncProgress[i] >= syncProgress[i - 1], `playlist sync progress went backwards: ${syncProgress[i - 1]} -> ${syncProgress[i]}`);
  }

  mockPlexPlaylists = [];
  let cancelSync = false;
  await assert.rejects(
    () => syncMediaServerPlaylists("plex", {
      isCancelled: () => cancelSync,
      onProgress: () => {
        if (mockPlexPlaylists.length >= 1) cancelSync = true;
      },
      yieldToEventLoop: async () => {
        if (mockPlexPlaylists.length >= 1) cancelSync = true;
      },
    }),
    /cancel/i,
  );
  assert.equal(mockPlexPlaylists.length, 1, "cancelled playlist sync must not create remaining playlists");

  // Handlers thread stopRequested into compareWithServer and syncMediaServerPlaylists.
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { handleReconcileMediaServers, handleSyncMediaServerPlaylists } = await import("../commands/handlers/maintenance-handlers.js");
  const cancelReconcileId = CommandQueueManager.push("ReconcileMediaServers", { server: "plex", fix: true, cancelRequested: true }, "plex");
  await assert.rejects(
    () => handleReconcileMediaServers(CommandQueueManager.get(cancelReconcileId) as any, {
      updateCommandDescription: () => {},
      yieldToEventLoop: async () => {},
    } as any),
    /cancel/i,
  );
  const cancelSyncId = CommandQueueManager.push("SyncMediaServerPlaylists", { server: "plex", cancelRequested: true }, "plex");
  await assert.rejects(
    () => handleSyncMediaServerPlaylists(CommandQueueManager.get(cancelSyncId) as any, {
      updateCommandDescription: () => {},
      yieldToEventLoop: async () => {},
    } as any),
    /cancel/i,
  );
});

test("playlist sync preserves existing managed playlists when files exist on disk but 0 tracks are indexed yet, and deletes genuinely empty playlists", async () => {
  const roots = await libraryRoots();
  const { syncPlaylistsToMediaServer, playlistSyncMarker } = await import("./playlist-sync.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare("UPDATE Libraries SET enabled = 1").run();

  const rec = db.prepare("INSERT INTO Recordings (mbid, title) VALUES ('unindexed-rec', 'Unindexed Song') RETURNING id").get() as { id: number };
  const filePath = path.join(roots.music, "Artist", "NewAlbum", "01.flac");
  const fileRow = db.prepare(`INSERT INTO TrackFiles (recording_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, ?, 'stereo', ?, 'x', 'music', 'x', 'flac', 'track', 'audio') RETURNING id`).get(rec.id, stereo.id, filePath) as { id: number };

  const pl = db.prepare("INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'safe-1', 'My Mix') RETURNING id").get() as { id: number };
  db.prepare("INSERT INTO PlaylistTracks (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id) VALUES (?, 1, 's-1', 'Unindexed Song', 'A', 'ap', 'Alb', 180, ?)").run(pl.id, rec.id);

  const marker = playlistSyncMarker({ provider: "tidal", category: "playlist", listId: "safe-1" });
  mockPlexPlaylists.push({ ratingKey: "plex-keep", title: "My Mix (TIDAL)", summary: marker, smart: false, items: ["old-track-key"] });
  mockJellyfinPlaylists.push({ Id: "jf-keep", Name: "My Mix (TIDAL)", Overview: marker, items: [{ Id: "old-jf-item", PlaylistItemId: "e-old" }] });

  // Neither Plex nor Jellyfin has indexed the track yet -> 0 matched tracks, skippedTracks === 1.
  plexTracks = [];
  jellyfinAudioItems = [];

  const plexReport = await syncPlaylistsToMediaServer("plex");
  assert.equal(plexReport.deleted, 0, "must NOT delete existing Plex playlist when local files are unindexed");
  assert.equal(plexReport.skippedTracks, 1);
  assert.equal(mockPlexPlaylists.length, 1);
  assert.equal(mockPlexPlaylists[0].ratingKey, "plex-keep");
  assert.ok(scannedByPlex().some(([section, scanned]) => section === "1" && scanned === "/music/Artist/NewAlbum"));

  const jfReport = await syncPlaylistsToMediaServer("jellyfin");
  assert.equal(jfReport.deleted, 0, "must NOT delete existing Jellyfin playlist when local files are unindexed");
  assert.equal(jfReport.skippedTracks, 1);
  assert.equal(mockJellyfinPlaylists.length, 1);
  assert.equal(mockJellyfinPlaylists[0].Id, "jf-keep");
  assert.ok(toldToJellyfin().includes("D:/Media/albums/Artist/NewAlbum"));

  // Once the playlist genuinely has 0 local files on disk, it IS deleted from both servers.
  db.prepare("DELETE FROM TrackFiles WHERE id = ?").run(fileRow.id);
  const plexEmpty = await syncPlaylistsToMediaServer("plex");
  assert.equal(plexEmpty.deleted, 1);
  assert.equal(mockPlexPlaylists.length, 0);

  const jfEmpty = await syncPlaylistsToMediaServer("jellyfin");
  assert.equal(jfEmpty.deleted, 1);
  assert.equal(mockJellyfinPlaylists.length, 0);
});

test("lastPlaylistSync matches ref_id='all' automatic syncs and lastComparison persists repairableCount", async () => {
  await seedLibrary();
  const { lastComparison, lastPlaylistSync } = await import("./media-server-check.js");
  const { queueMediaServerPlaylistSync } = await import("./playlist-sync.js");
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { handleReconcileMediaServers, handleSyncMediaServerPlaylists } = await import("../commands/handlers/maintenance-handlers.js");
  const { parseMediaServerComparisonContract } = await import("../../contracts/config.js");

  database.db.prepare("DELETE FROM Commands WHERE name IN ('SyncMediaServerPlaylists', 'ReconcileMediaServers')").run();
  await queueMediaServerPlaylistSync();
  assert.equal(lastPlaylistSync("plex").status, "running");
  assert.equal(lastPlaylistSync("jellyfin").status, "running");

  const allCmd = database.db.prepare(
    "SELECT id FROM Commands WHERE name = 'SyncMediaServerPlaylists' AND ref_id = 'all' ORDER BY id DESC LIMIT 1",
  ).get() as { id: number };
  await handleSyncMediaServerPlaylists(CommandQueueManager.get(allCmd.id) as any, {
    updateCommandDescription: (job: { id: number }, { description }: { description?: string }) =>
      CommandQueueManager.updateState(job.id, { payloadPatch: { description } }),
    yieldToEventLoop: async () => {},
  } as any);
  CommandQueueManager.complete(allCmd.id);
  assert.equal(lastPlaylistSync("plex").status, "done");
  assert.equal(lastPlaylistSync("jellyfin").status, "done");

  // Reconcile with 1 split artist + 1 split album + 1 misidentified album => repairableCount = 3.
  plexArtists = [plexItem("101", "Dire Straits", "local://1"), plexItem("102", "Dire Straits", "plex://artist/a", DIRE)];
  plexAlbums = [plexItem("201", "Making Movies", "local://2"), plexItem("202", "Making Movies", "local://3")];
  plexTracks = [
    plexTrack("101", "201", "Dire/Standard/1.flac"),
    plexTrack("102", "202", "Dire/Standard/2.flac"),
    plexTrack("102", "202", "Dire/Standard/3.flac"),
  ];
  const cmdId = CommandQueueManager.push("ReconcileMediaServers", { server: "plex", fix: false }, "plex");
  await handleReconcileMediaServers(CommandQueueManager.get(cmdId) as any, {
    updateCommandDescription: (job: { id: number }, { description }: { description?: string }) =>
      CommandQueueManager.updateState(job.id, { payloadPatch: { description } }),
    yieldToEventLoop: async () => {},
  } as any);
  CommandQueueManager.complete(cmdId);

  const comparison = parseMediaServerComparisonContract(lastComparison("plex"));
  assert.equal(comparison.status, "done");
  assert.equal(comparison.repairableCount, 3);

  // Legacy row without repairableCount keeps repairableCount and report undefined.
  const legacyId = CommandQueueManager.push("ReconcileMediaServers", { server: "jellyfin", fix: false, description: "Compared 2 albums." }, "jellyfin");
  CommandQueueManager.complete(legacyId);
  const legacy = parseMediaServerComparisonContract(lastComparison("jellyfin"));
  assert.equal(legacy.status, "done");
  assert.equal(legacy.repairableCount, undefined);
  assert.equal(legacy.report, undefined);
});

test("handleReconcileMediaServers persists structured comparisonReport capped at 200 per bucket with exact totals", async () => {
  await seedLibrary();
  const { lastComparison } = await import("./media-server-check.js");
  const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
  const { handleReconcileMediaServers } = await import("../commands/handlers/maintenance-handlers.js");
  const { parseMediaServerComparisonContract } = await import("../../contracts/config.js");

  database.db.prepare("DELETE FROM Commands WHERE name = 'ReconcileMediaServers'").run();

  // Split artist + split album + misidentified album + mixed album + repair error on fix.
  plexArtists = [
    plexItem("101", "Dire Straits", "local://1"),
    plexItem("102", "Dire Straits", "plex://artist/a", DIRE),
  ];
  plexAlbums = [
    plexItem("201", "Making Movies", "local://2"),
    plexItem("202", "Making Movies", "local://3"),
    plexItem("203", "Making Movies (Combined)", "local://4"),
  ];
  plexTracks = [
    plexTrack("101", "201", "Dire/Standard/1.flac"),
    plexTrack("102", "202", "Dire/Standard/2.flac"),
    plexTrack("102", "202", "Dire/Standard/3.flac"),
    plexTrack("102", "203", "Dire/Standard/1.flac"),
    plexTrack("102", "203", "Dire/Deluxe/1.flac"),
  ];
  failingPlexRequest = "/library/metadata/202/match";

  const cmdId = CommandQueueManager.push("ReconcileMediaServers", { server: "plex", fix: true }, "plex");
  await handleReconcileMediaServers(CommandQueueManager.get(cmdId) as any, {
    updateCommandDescription: (job: { id: number }, { description }: { description?: string }) =>
      CommandQueueManager.updateState(job.id, { payloadPatch: { description } }),
    yieldToEventLoop: async () => {},
  } as any);
  CommandQueueManager.complete(cmdId);

  const comparison = parseMediaServerComparisonContract(lastComparison("plex"));
  assert.equal(comparison.status, "done");
  assert.equal(comparison.repairableCount, 3);
  assert.ok(comparison.report, "completed comparison must expose structured report");
  assert.equal(comparison.report.albums, 3);
  assert.deepEqual(comparison.report.split, [
    { kind: "artist", title: "Dire Straits" },
    { kind: "album", title: "Making Movies" },
  ]);
  assert.equal(comparison.report.splitTotal, 2);
  assert.deepEqual(comparison.report.misidentified, [
    { kind: "album", title: "Making Movies" },
  ]);
  assert.equal(comparison.report.misidentifiedTotal, 1);
  assert.deepEqual(comparison.report.mixed, ["Making Movies (Combined)"]);
  assert.equal(comparison.report.mixedTotal, 1);
  assert.equal(comparison.report.fixed, 2);
  assert.equal(comparison.report.errors.length, 1);
  assert.equal(comparison.report.errorsTotal, 1);

  // Verify 200-entry bucket cap with exact total counts using 205 misidentified Jellyfin albums.
  failingPlexRequest = null;
  onPlexRequest = null;
  const { music } = await libraryRoots();
  const { db } = database;
  const insertAlbum = db.prepare("INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title) VALUES (?, 1, ?, ?) RETURNING id");
  const insertEdition = db.prepare("INSERT INTO AlbumEditions (mbid, release_group_id, release_group_mbid, artist_mbid, title) VALUES (?, ?, ?, ?, ?) RETURNING id");
  const insertFile = db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, release_group_id, album_edition_id, file_path, relative_path, library_root, filename, extension, file_type, quality)
    VALUES (1, ?, ?, ?, ?, 'music', '1.flac', 'flac', 'track', 'LOSSLESS')
  `);
  jellyfinAlbums = [];
  for (let i = 1; i <= 205; i++) {
    const hex = i.toString(16).padStart(12, "0");
    const rgMbid = `aaaaaaaa-0000-4000-8000-${hex}`;
    const edMbid = `bbbbbbbb-0000-4000-8000-${hex}`;
    const title = `Bulk Album ${String(i).padStart(3, "0")}`;
    const folder = `Bulk/Album-${String(i).padStart(3, "0")}`;
    const rg = insertAlbum.get(rgMbid, DIRE, title) as { id: number };
    const ed = insertEdition.get(edMbid, rg.id, rgMbid, DIRE, title) as { id: number };
    insertFile.run(rg.id, ed.id, path.join(music, folder, "1.flac"), `${folder}/1.flac`);
    jellyfinAlbums.push({
      Id: `jf-bulk-${i}`,
      Name: title,
      Path: `D:\\Media\\albums\\Bulk\\Album-${String(i).padStart(3, "0")}`,
      ProviderIds: {},
    });
  }

  const bulkCmdId = CommandQueueManager.push("ReconcileMediaServers", { server: "jellyfin", fix: false }, "jellyfin");
  await handleReconcileMediaServers(CommandQueueManager.get(bulkCmdId) as any, {
    updateCommandDescription: (job: { id: number }, { description }: { description?: string }) =>
      CommandQueueManager.updateState(job.id, { payloadPatch: { description } }),
    yieldToEventLoop: async () => {},
  } as any);
  CommandQueueManager.complete(bulkCmdId);

  const bulkComparison = parseMediaServerComparisonContract(lastComparison("jellyfin"));
  assert.equal(bulkComparison.status, "done");
  assert.equal(bulkComparison.repairableCount, 205);
  assert.ok(bulkComparison.report);
  assert.equal(bulkComparison.report.albums, 205);
  assert.equal(bulkComparison.report.misidentified.length, 200);
  assert.equal(bulkComparison.report.misidentifiedTotal, 205);
  assert.equal(bulkComparison.report.misidentified[0].title, "Bulk Album 001");
  assert.equal(bulkComparison.report.misidentified[199].title, "Bulk Album 200");

  // Contract parser rejects malformed report items.
  assert.throws(() => parseMediaServerComparisonContract({
    status: "done",
    message: "Compared 1 album.",
    report: {
      albums: 1,
      split: [{ kind: "track", title: "Bad" }],
      splitTotal: 1,
      misidentified: [],
      misidentifiedTotal: 0,
      mixed: [],
      mixedTotal: 0,
      fixed: 0,
      errors: [],
      errorsTotal: 0,
    },
  }));
});

test("one failing Plex scanFolder does not abort remaining changed folders or video artist refreshes", async () => {
  const roots = await libraryRoots();
  const folderA = path.join(roots.music, "ArtistA", "AlbumA");
  const folderB = path.join(roots.music, "ArtistB", "AlbumB");
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });

  plexArtists = [
    { ratingKey: "301", title: "Bakermat", guid: "mbid://11111111-1111-1111-1111-111111111111", Guid: [] },
  ];
  failingPlexRequest = `/library/sections/1/refresh?path=${encodeURIComponent("/music/ArtistA/AlbumA")}`;

  changes.libraryFoldersChanged(folderA, folderB);
  changes.libraryVideoArtistChanged({ name: "Bakermat", mbid: "11111111-1111-1111-1111-111111111111" });
  await changes.tellMediaServers();

  assert.deepEqual(scannedByPlex(), [
    ["1", "/music/ArtistA/AlbumA"],
    ["1", "/music/ArtistB/AlbumB"],
  ]);
  assert.deepEqual(changesInPlex(), ["/library/metadata/301/refresh"]);
});

test("syncMediaServerPlaylists relinks previously unresolved PlaylistTracks before syncing to Plex and Jellyfin", async () => {
  const roots = await libraryRoots();
  const { syncMediaServerPlaylists, playlistSyncMarker } = await import("./playlist-sync.js");
  const { resetSqliteWriteMutexStatsForTests, sqliteWriteMutexDiagnostics } = await import("../../database/sqlite-write-mutex.js");
  const { db } = database;
  const stereo = db.prepare("SELECT id FROM Libraries WHERE name = 'Stereo'").get() as { id: number };
  db.prepare("UPDATE Libraries SET enabled = 1").run();

  // Followed playlist track was saved before the artist was imported, so recording_id is NULL.
  const pl = db.prepare(
    "INSERT INTO Playlists (provider, category, list_id, title) VALUES ('tidal', 'playlist', 'relink-sync', 'Fresh Imports') RETURNING id",
  ).get() as { id: number };
  db.prepare(`
    INSERT INTO PlaylistTracks
      (playlist_id, position, provider_track_id, title, artist_name, artist_provider_id, album_title, duration, recording_id)
    VALUES (?, 1, 'pt-pompeii', 'Pompeii', 'Bastille', 'a-bastille', 'Bad Blood', 214, NULL)
  `).run(pl.id);

  // Later, the artist & recording are imported and downloaded on disk.
  const artist = db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Bastille') RETURNING id")
    .get(id("e")) as { id: number };
  const rec = db.prepare("INSERT INTO Recordings (mbid, artist_metadata_id, title, length_ms, is_video) VALUES (?, ?, 'Pompeii', 214000, 0) RETURNING id")
    .get(id("f"), artist.id) as { id: number };
  db.prepare("INSERT INTO RecordingArtistCredits (recording_id, artist_id, ordinal, credited_name) VALUES (?, ?, 0, 'Bastille')")
    .run(rec.id, artist.id);
  const localPath = path.join(roots.music, "Bastille", "Bad Blood", "01 Pompeii.flac");
  db.prepare(`
    INSERT INTO TrackFiles (recording_id, artist_metadata_id, library_id, library_slot, file_path, relative_path, library_root, filename, extension, file_type, file_class)
    VALUES (?, ?, ?, 'stereo', ?, 'Bastille/Bad Blood/01 Pompeii.flac', 'music', '01 Pompeii.flac', 'flac', 'track', 'audio')
  `).run(rec.id, artist.id, stereo.id, localPath);

  plexTracks = [plexTrack("1", "10", "Bastille/Bad Blood/01 Pompeii.flac")];
  jellyfinAudioItems = [{ Id: "jf-pompeii", Path: "D:\\Media\\albums\\Bastille\\Bad Blood\\01 Pompeii.flac" }];

  resetSqliteWriteMutexStatsForTests();
  const reports = await syncMediaServerPlaylists();

  const persistedRecordingId = db.prepare("SELECT recording_id FROM PlaylistTracks WHERE playlist_id = ? AND position = 1")
    .pluck().get(pl.id) as number | null;
  assert.equal(persistedRecordingId, rec.id, "syncMediaServerPlaylists must persist newly resolved recording_id");
  assert.ok(
    sqliteWriteMutexDiagnostics().byLabel.some((entry) => entry.label === "playlists:relink" && entry.grants >= 1),
    "syncMediaServerPlaylists must relink under playlists:relink write gate",
  );

  const marker = playlistSyncMarker({ provider: "tidal", category: "playlist", listId: "relink-sync" });
  assert.deepEqual(reports.map((r) => ({ server: r.server, created: r.created, errors: r.errors })), [
    { server: "plex", created: 1, errors: [] },
    { server: "jellyfin", created: 1, errors: [] },
  ]);
  const plexSynced = mockPlexPlaylists.find((p) => p.summary === marker);
  assert.ok(plexSynced, "Plex playlist must be created from relinked track");
  assert.deepEqual(plexSynced!.items, ["Bastille/Bad Blood/01 Pompeii.flac"]);
  const jfSynced = mockJellyfinPlaylists.find((p) => p.Overview === marker);
  assert.ok(jfSynced, "Jellyfin playlist must be created from relinked track");
  assert.deepEqual(jfSynced!.items.map((item) => item.Id), ["jf-pompeii"]);
});

test("queued child folders collapse when an ancestor strictly below the library root is also queued", async () => {
  const roots = await libraryRoots();
  const artistDir = path.join(roots.music, "Bastille");
  const album1 = path.join(artistDir, "Bad Blood");
  const disc1 = path.join(album1, "Disc 1");
  const album2 = path.join(artistDir, "Wild World");
  const siblingPrefix = path.join(roots.music, "Bastille-Live", "Show");
  for (const dir of [disc1, album2, siblingPrefix]) fs.mkdirSync(dir, { recursive: true });

  // Library root itself must stay ignored and never collapse sub-folders.
  changes.libraryFoldersChanged(disc1, album1, artistDir, album2, siblingPrefix, roots.music);
  await changes.tellMediaServers();

  assert.deepEqual(scannedByPlex(), [
    ["1", "/music/Bastille"],
    ["1", "/music/Bastille-Live/Show"],
  ]);
  assert.deepEqual(toldToJellyfin(), [
    "D:/Media/albums/Bastille",
    "D:/Media/albums/Bastille-Live/Show",
  ]);

  // Multi-disc album without artist ancestor collapses discs into the album folder.
  plexRequests = [];
  jellyfinRequests = [];
  const disc2 = path.join(album1, "Disc 2");
  fs.mkdirSync(disc2, { recursive: true });
  changes.libraryFoldersChanged(disc1, disc2, album1);
  await changes.tellMediaServers();

  assert.deepEqual(scannedByPlex(), [["1", "/music/Bastille/Bad Blood"]]);
  assert.deepEqual(toldToJellyfin(), ["D:/Media/albums/Bastille/Bad Blood"]);
});

test("concurrent tellMediaServers calls serialize without overlapping Plex flushes", async () => {
  const roots = await libraryRoots();
  const folderA = path.join(roots.music, "ArtistOne", "AlbumOne");
  const folderB = path.join(roots.music, "ArtistTwo", "AlbumTwo");
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });

  let inFlightSections = 0;
  let maxConcurrentSections = 0;
  let sectionsCalls = 0;
  let releaseFirst!: () => void;
  let firstReached!: () => void;
  const firstEntered = new Promise<void>((resolve) => { firstReached = resolve; });
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  onPlexRequest = async (req) => {
    if (req.url !== "/library/sections") return;
    sectionsCalls += 1;
    inFlightSections += 1;
    maxConcurrentSections = Math.max(maxConcurrentSections, inFlightSections);
    try {
      if (sectionsCalls === 1) {
        firstReached();
        await firstGate;
      }
    } finally {
      inFlightSections -= 1;
    }
  };

  changes.libraryFoldersChanged(folderA);
  const first = changes.tellMediaServers();
  await firstEntered;

  try {
    changes.libraryFoldersChanged(folderB);
    const second = changes.tellMediaServers();

    // Give an unserialized second flush enough time to resolve closestExisting and hit /library/sections.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.equal(sectionsCalls, 1, "second flush must not start while first flush is in flight");
    assert.equal(maxConcurrentSections, 1, "Plex flushes must never overlap");

    releaseFirst();
    await Promise.all([first, second]);
  } finally {
    releaseFirst();
  }

  assert.equal(maxConcurrentSections, 1, "Plex flushes remained strictly serialized");
  assert.equal(sectionsCalls, 2, "follow-up flush ran after the first completed");
  assert.deepEqual(scannedByPlex(), [
    ["1", "/music/ArtistOne/AlbumOne"],
    ["1", "/music/ArtistTwo/AlbumTwo"],
  ]);
});

test("changes arriving mid-flush re-schedule a follow-up timer and flushMediaServerNotifications drains pending work", async () => {
  const roots = await libraryRoots();
  const folderA = path.join(roots.music, "MidFlushA", "Album");
  const folderB = path.join(roots.music, "MidFlushB", "Album");
  const folderC = path.join(roots.music, "ShutdownC", "Album");
  for (const dir of [folderA, folderB, folderC]) fs.mkdirSync(dir, { recursive: true });
  plexArtists = [
    { ratingKey: "401", title: "Bakermat", guid: "local://401", Guid: [] },
  ];

  const scheduledCollectCallbacks: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  const wrappedSetTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(fn, delay, ...args);
    if (delay === 30_000) {
      scheduledCollectCallbacks.push(() => fn(...args));
    }
    return handle;
  }) as typeof setTimeout;
  globalThis.setTimeout = wrappedSetTimeout;

  try {
    let releaseFirst!: () => void;
    let firstReached!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstReached = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let blockedOnce = false;

    onPlexRequest = async (req) => {
      if (req.url === "/library/sections" && !blockedOnce) {
        blockedOnce = true;
        firstReached();
        await firstGate;
      }
    };

    changes.libraryFoldersChanged(folderA);
    scheduledCollectCallbacks.length = 0;

    const first = changes.tellMediaServers();
    await firstEntered;

    try {
      // Queue follow-up changes mid-flush without calling tellMediaServers().
      changes.libraryFoldersChanged(folderB);
      changes.libraryVideoArtistChanged({ name: "Bakermat", mbid: null });
      assert.equal(scheduledCollectCallbacks.length, 0, "no competing collect timer should arm while a flush is in flight");
    } finally {
      releaseFirst();
    }
    await first;

    assert.deepEqual(scannedByPlex(), [["1", "/music/MidFlushA/Album"]]);
    assert.equal(scheduledCollectCallbacks.length, 1, "a follow-up collect timer must be re-scheduled when changes arrived mid-flush");

    // Fire the re-scheduled timer callback and wait for the follow-up flush to settle.
    scheduledCollectCallbacks[0]();
    await changes.flushMediaServerNotifications();

    assert.deepEqual(scannedByPlex(), [
      ["1", "/music/MidFlushA/Album"],
      ["1", "/music/MidFlushB/Album"],
    ]);
    assert.deepEqual(changesInPlex(), ["/library/metadata/401/refresh"]);

    // Queued work waiting on the debounce timer is drained immediately by flushMediaServerNotifications().
    plexRequests = [];
    changes.libraryFoldersChanged(folderC);
    await changes.flushMediaServerNotifications();
    assert.deepEqual(scannedByPlex(), [["1", "/music/ShutdownC/Album"]]);

    // A second flush with no new changes is a no-op.
    plexRequests = [];
    await changes.flushMediaServerNotifications();
    assert.deepEqual(scannedByPlex(), []);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
