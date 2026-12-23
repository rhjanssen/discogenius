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

const AFROJACK_MBID = "11111111-1111-4111-8111-111111111111";
const PRIVATE_INV_MBID = "22222222-2222-4222-8222-222222222222";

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

    if (req.url === "/library/sections/1/all?type=8&includeGuids=1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        MediaContainer: {
          Metadata: [
            {
              ratingKey: "101",
              title: "AFROJACK",
              guid: `mbid://${AFROJACK_MBID}`,
              Guid: [{ id: `mbid://${AFROJACK_MBID}` }],
              Location: [{ path: "/music/AFROJACK" }],
            },
            {
              ratingKey: "102",
              title: "AFROJACK",
              guid: "local://999",
              Guid: [],
              Location: [{ path: "/music/AFROJACK" }],
            },
          ],
        },
      }));
      return;
    }

    if (req.url === "/library/sections/1/all?type=9&includeGuids=1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        MediaContainer: {
          Metadata: [
            {
              ratingKey: "201",
              title: "Private Investigations",
              guid: "local://album-1",
              Guid: [],
              Location: [{ path: "/music/Dire Straits/Private Investigations" }],
            },
            {
              ratingKey: "202",
              title: "Private Investigations",
              guid: `mbid://${PRIVATE_INV_MBID}`,
              Guid: [{ id: `mbid://${PRIVATE_INV_MBID}` }],
              Location: [{ path: "/music/Dire Straits/Private Investigations" }],
            },
          ],
        },
      }));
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
      const includeType = new URL(`http://localhost${req.url}`).searchParams.get("IncludeItemTypes");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (includeType === "MusicArtist") {
        res.end(JSON.stringify({
          Items: [
            {
              Id: "jf-artist-1",
              Name: "AFROJACK",
              Type: "MusicArtist",
              Path: "/music/AFROJACK",
              ProviderIds: { MusicBrainzArtist: AFROJACK_MBID },
            },
          ],
        }));
      } else {
        res.end(JSON.stringify({
          Items: [
            {
              Id: "jf-album-1",
              Name: "Private Investigations",
              Type: "MusicAlbum",
              Path: "/music/Dire Straits/Private Investigations",
              ProviderIds: { MusicBrainzAlbum: PRIVATE_INV_MBID },
            },
          ],
        }));
      }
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
  database.db.prepare("DELETE FROM TrackFiles").run();
  database.db.prepare("DELETE FROM AlbumEditions").run();
  database.db.prepare("DELETE FROM Albums").run();
  database.db.prepare("DELETE FROM ArtistMetadata").run();
});

after(async () => {
  await Promise.all([
    new Promise<void>((resolve) => plexServer.close(() => resolve())),
    new Promise<void>((resolve) => jellyfinServer.close(() => resolve())),
  ]);
  database.closeDatabase();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function seedMediaServerCatalog() {
  const { music } = await libraryRoots();
  database.db.prepare(`
    INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, ?, 'AFROJACK')
  `).run(AFROJACK_MBID);
  database.db.prepare(`
    INSERT INTO ArtistMetadata (id, mbid, name) VALUES (2, '33333333-3333-4333-8333-333333333333', 'Dire Straits')
  `).run();
  database.db.prepare(`
    INSERT INTO Albums (id, mbid, artist_metadata_id, artist_mbid, title)
    VALUES (10, ?, 2, '33333333-3333-4333-8333-333333333333', 'Private Investigations')
  `).run(PRIVATE_INV_MBID);
  database.db.prepare(`
    INSERT INTO TrackFiles (
      artist_metadata_id, release_group_id, file_path, relative_path, library_root,
      filename, extension, file_type, quality
    ) VALUES
      (1, NULL, @music || '/AFROJACK/Singles/01 - Track.flac', 'AFROJACK/Singles/01 - Track.flac', 'music', '01 - Track.flac', 'flac', 'track', 'LOSSLESS'),
      (2, 10, @music || '/Dire Straits/Private Investigations/01 - Sultans.flac', 'Dire Straits/Private Investigations/01 - Sultans.flac', 'music', '01 - Sultans.flac', 'flac', 'track', 'LOSSLESS')
  `).run({ music });
}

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

test("reconcileMediaServers dry-run reports Plex duplicates and local:// mismatches without mutating servers", async () => {
  await seedMediaServerCatalog();

  const report = await reconcile.reconcileMediaServers({ dryRun: true });
  assert.equal(report.dryRun, true);
  assert.equal(report.plex.duplicateArtists.length, 1);
  assert.equal(report.plex.duplicateArtists[0].targetRatingKey, "101");
  assert.deepEqual(report.plex.duplicateArtists[0].sourceRatingKeys, ["102"]);
  assert.equal(report.plex.mismatchedArtists.length, 1);
  assert.equal(report.plex.mismatchedArtists[0].ratingKey, "102");
  assert.equal(report.plex.mismatchedArtists[0].targetMbid, AFROJACK_MBID);

  assert.equal(report.plex.duplicateAlbums.length, 1);
  assert.equal(report.plex.duplicateAlbums[0].targetRatingKey, "202");
  assert.deepEqual(report.plex.duplicateAlbums[0].sourceRatingKeys, ["201"]);
  assert.equal(report.plex.mismatchedAlbums.length, 1);
  assert.equal(report.plex.mismatchedAlbums[0].ratingKey, "201");
  assert.equal(report.plex.mismatchedAlbums[0].targetMbid, PRIVATE_INV_MBID);

  assert.equal(report.plex.mergesApplied, 0);
  assert.equal(report.plex.matchesFixed, 0);
  assert.equal(report.jellyfin.matchedItems, 2);
  assert.equal(report.jellyfin.itemsRefreshed, 0);

  // Zero mutating requests on dry-run
  assert.equal(plexRequests.some((r) => r.method !== "GET"), false);
  assert.equal(jellyfinRequests.some((r) => r.method !== "GET"), false);
});

test("reconcileMediaServers apply merges duplicates, fixes matches on Plex, and refreshes Jellyfin items", async () => {
  await seedMediaServerCatalog();

  const report = await reconcile.reconcileMediaServers({ dryRun: false });
  assert.equal(report.dryRun, false);
  assert.equal(report.plex.mergesApplied, 2);
  assert.equal(report.plex.matchesFixed, 2);
  assert.equal(report.plex.itemsRefreshed, 4);
  assert.equal(report.jellyfin.itemsRefreshed, 2);

  assert.ok(plexRequests.some((r) => r.method === "PUT" && r.url === "/library/sections/1/merge?ids=101,102"));
  assert.ok(plexRequests.some((r) => r.method === "PUT" && r.url === "/library/sections/1/merge?ids=202,201"));
  assert.ok(plexRequests.some((r) => r.method === "PUT" && r.url.startsWith("/library/metadata/102/match?")));
  assert.ok(plexRequests.some((r) => r.method === "PUT" && r.url.startsWith("/library/metadata/201/match?")));

  assert.ok(jellyfinRequests.some((r) => r.method === "POST" && r.url.startsWith("/Items/jf-artist-1/Refresh")));
  assert.ok(jellyfinRequests.some((r) => r.method === "POST" && r.url.startsWith("/Items/jf-album-1/Refresh")));
});
