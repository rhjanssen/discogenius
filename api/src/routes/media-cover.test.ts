import assert from "node:assert/strict";
import fs from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import express from "express";
import * as jpeg from "jpeg-js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-media-cover-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.media-cover-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let setArtworkHttpFetcher: typeof import("../services/metadata/media-cover-image.js").setArtworkHttpFetcher;
let server: Server;
let baseUrl: string;
const originalFetch = globalThis.fetch;

before(async () => {
  dbModule = await import("../database.js");
  dbModule.initDatabase();
  const mediaCoverRouter = (await import("./media-cover.js")).default;
  ({ setArtworkHttpFetcher } = await import("../services/metadata/media-cover-image.js"));
  const app = express();
  app.use("/media-cover", mediaCoverRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  setArtworkHttpFetcher(null);
  globalThis.fetch = originalFetch;
  fs.rmSync(path.join(tempDir, "media-cover"), { recursive: true, force: true });
});

after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeCurrentMarker(folder: string, coverType: string): void {
  fs.writeFileSync(
    path.join(folder, `.${coverType.toLowerCase()}.source.json`),
    JSON.stringify({
      url: "https://example.test/cover.jpg",
      preference: "canonical",
      fulfilledBy: "canonical",
    }),
  );
}

function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ statusCode: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, options, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        statusCode: response.statusCode || 0,
        body: Buffer.concat(chunks),
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

test("album requests serve the exact requested derivative before larger variants", async () => {
  const folder = path.join(tempDir, "media-cover", "Albums", "exact-album");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), Buffer.alloc(50, 5));
  fs.writeFileSync(path.join(folder, "cover-250.jpg"), Buffer.alloc(25, 2));
  writeCurrentMarker(folder, "Cover");

  const derivative = await fetch(`${baseUrl}/media-cover/Albums/exact-album/cover-250.jpg`);
  assert.equal(derivative.status, 200);
  assert.deepEqual(Buffer.from(await derivative.arrayBuffer()), Buffer.alloc(25, 2));

  const stableAlias = await fetch(`${baseUrl}/media-cover/Albums/exact-album/cover.jpg`);
  assert.equal(stableAlias.status, 200);
  assert.deepEqual(Buffer.from(await stableAlias.arrayBuffer()), Buffer.alloc(50, 5));
});

test("edition requests serve only the exact release MBID cache", async () => {
  const firstFolder = path.join(tempDir, "media-cover", "AlbumEditions", "release-one");
  const secondFolder = path.join(tempDir, "media-cover", "AlbumEditions", "release-two");
  fs.mkdirSync(firstFolder, { recursive: true });
  fs.mkdirSync(secondFolder, { recursive: true });
  fs.writeFileSync(path.join(firstFolder, "cover.jpg"), Buffer.alloc(40, 1));
  fs.writeFileSync(path.join(secondFolder, "cover.jpg"), Buffer.alloc(40, 2));
  writeCurrentMarker(firstFolder, "Cover");
  writeCurrentMarker(secondFolder, "Cover");

  const first = await fetch(`${baseUrl}/media-cover/AlbumEditions/release-one/cover.jpg`);
  const second = await fetch(`${baseUrl}/media-cover/AlbumEditions/release-two/cover.jpg`);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), Buffer.alloc(40, 1));
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), Buffer.alloc(40, 2));
});

test("detail requests prefer the origin over a smaller cached derivative", async () => {
  const folder = path.join(tempDir, "media-cover", "Albums", "origin-fallback-album");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover.jpg"), Buffer.alloc(100, 9));
  fs.writeFileSync(path.join(folder, "cover-250.jpg"), Buffer.alloc(25, 2));
  writeCurrentMarker(folder, "Cover");

  const response = await fetch(
    `${baseUrl}/media-cover/Albums/origin-fallback-album/cover-500.jpg`,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(100, 9));
});

test("video card requests serve the 250px derivative instead of the full origin", async () => {
  const folder = path.join(tempDir, "media-cover", "Videos", "exact-video");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover.jpg"), Buffer.alloc(100, 9));
  fs.writeFileSync(path.join(folder, "cover-250.jpg"), Buffer.alloc(20, 2));
  writeCurrentMarker(folder, "Cover");

  const derivative = await fetch(`${baseUrl}/media-cover/Videos/exact-video/cover-250.jpg`);
  assert.equal(derivative.status, 200);
  assert.deepEqual(Buffer.from(await derivative.arrayBuffer()), Buffer.alloc(20, 2));

  const origin = await fetch(`${baseUrl}/media-cover/Videos/exact-video/cover.jpg`);
  assert.equal(origin.status, 200);
  assert.deepEqual(Buffer.from(await origin.arrayBuffer()), Buffer.alloc(20, 2));
});

test("local covers expose validators, content length, HEAD, and conditional 304", async () => {
  const folder = path.join(tempDir, "media-cover", "Albums", "validated-album");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), Buffer.alloc(64, 7));
  writeCurrentMarker(folder, "Cover");

  const url = `${baseUrl}/media-cover/Albums/validated-album/cover-500.jpg`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-length"), "64");
  assert.ok(first.headers.get("last-modified"));
  assert.ok(first.headers.get("etag"));
  assert.equal(first.headers.get("accept-ranges"), "bytes");
  assert.equal(first.headers.get("cache-control"), "public, max-age=0, stale-while-revalidate=2592000");
  await first.arrayBuffer();

  const conditional = await rawRequest(url, {
    headers: { "If-None-Match": String(first.headers.get("etag")) },
  });
  assert.equal(conditional.statusCode, 304);
  assert.equal(conditional.body.byteLength, 0);

  const head = await fetch(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "64");
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const revisioned = await fetch(`${url}?rev=content-revision`);
  assert.equal(revisioned.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("a cover nobody looked at before is fetched once, stored, and served", async () => {
  const albumMbid = "route-cold-album";
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('route-cold-artist', 'Cold Artist')").run();
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, 'route-cold-artist', 'Cold Album', ?)")
    .run(albumMbid, JSON.stringify([{ coverType: "Cover", url: "https://example.test/remote.jpg" }]));
  const image = jpeg.encode({ width: 600, height: 600, data: Buffer.alloc(600 * 600 * 4, 90) }, 80).data;
  const fetched: string[] = [];
  setArtworkHttpFetcher(async (url) => {
    fetched.push(String(url));
    return { response: new Response(new Uint8Array(image)), url: new URL(String(url)) } as never;
  });

  const url = `${baseUrl}/media-cover/Albums/${albumMbid}/cover-250.jpg`;
  const responses = await Promise.all([rawRequest(url), rawRequest(url)]);
  assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
  assert.equal(jpeg.decode(responses[0].body).height, 250);
  assert.equal((await rawRequest(url)).statusCode, 200);
  assert.deepEqual(fetched, ["https://example.test/remote.jpg"]);
});

test("the picture of an artist who is not in the library is passed on, and nothing is stored", async () => {
  const mbid = "9efff43b-3b29-4082-824e-bc82f646f93d";
  const image = jpeg.encode({ width: 500, height: 500, data: Buffer.alloc(500 * 500 * 4, 90) }, 80).data;
  globalThis.fetch = async () => Response.json({
    id: mbid, artistname: "The Doors", images: [{ CoverType: "Poster", Url: "https://example.test/doors.jpg" }], Albums: [],
  });
  setArtworkHttpFetcher(async (url) => ({ response: new Response(new Uint8Array(image)), url: new URL(String(url)) }) as never);
  const { statusCode, body } = await rawRequest(`${baseUrl}/media-cover/${mbid}/poster-250.jpg`);
  assert.equal(statusCode, 200);
  assert.equal(jpeg.decode(body).height, 500);
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM ArtistMetadata WHERE mbid = ?").pluck().get(mbid), 0);
  assert.equal(fs.existsSync(path.join(tempDir, "media-cover", mbid)), false);
});

test("a missing cover is not asked for again on every view, and unknown ids never leave the server", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name, images) VALUES ('route-gone-artist', 'Gone', ?)")
    .run(JSON.stringify([{ coverType: "Poster", url: "https://example.test/gone.jpg" }]));
  let requests = 0;
  setArtworkHttpFetcher(async (url) => {
    requests += 1;
    return { response: new Response(null, { status: 503 }), url: new URL(String(url)) } as never;
  });

  assert.equal((await rawRequest(`${baseUrl}/media-cover/route-gone-artist/poster.jpg`)).statusCode, 404);
  const asked = requests;
  assert.ok(asked > 0);
  for (const missing of ["route-gone-artist/poster.jpg", "nobody/poster.jpg", "route-gone-artist/anything.jpg", "Albums/nothing/cover.jpg"]) {
    assert.equal((await rawRequest(`${baseUrl}/media-cover/${missing}`)).statusCode, 404);
  }
  assert.equal(requests, asked);
});

test("existing local covers are served immediately without blocking on source refresh", async () => {
  const albumMbid = "route-source-change-album";
  const artistMbid = "route-source-change-artist";
  const oldUrl = "https://example.test/artwork/old.jpg";
  const newUrl = "https://example.test/artwork/new.jpg";
  const folder = path.join(tempDir, "media-cover", "Albums", albumMbid);
  const oldBytes = Buffer.alloc(37, 7);

  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
    .run(artistMbid, "Route Source Change Artist");
  dbModule.db.prepare("INSERT INTO Albums (mbid, artist_mbid, title, images) VALUES (?, ?, ?, ?)")
    .run(
      albumMbid,
      artistMbid,
      "Route Source Change Album",
      JSON.stringify([{ coverType: "Cover", url: newUrl }]),
    );
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover-500.jpg"), oldBytes);
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: oldUrl, preference: "canonical", fulfilledBy: "canonical" }),
  );
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    return originalFetch(input, init);
  }) as typeof fetch;

  const response = await fetch(
    `${baseUrl}/media-cover/Albums/${albumMbid}/cover.jpg?source=canonical&rev=new`,
  );
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  assert.deepEqual(body, oldBytes);
  assert.equal(
    fetchCalls,
    1,
    "browser/fetch client for the assertion itself counts as one; route must not pull remote artwork",
  );
});

test("existing video covers are served immediately without blocking on source refresh", async () => {
  const oldUrl = "https://example.test/video/old.jpg";
  const newUrl = "https://example.test/video/new.jpg";
  const recording = dbModule.db.prepare(`
    INSERT INTO Recordings (title, is_video, cover_image_url, metadata_status)
    VALUES ('Changed Video Cover', 1, ?, 'provider_catalog')
    RETURNING id
  `).get(newUrl) as { id: number };
  const folder = path.join(tempDir, "media-cover", "Videos", String(recording.id));
  const oldBytes = Buffer.alloc(41, 3);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "cover.jpg"), oldBytes);
  fs.writeFileSync(path.join(folder, "cover-250.jpg"), Buffer.alloc(20, 3));
  fs.writeFileSync(
    path.join(folder, ".cover.source.json"),
    JSON.stringify({ url: oldUrl, preference: "canonical", fulfilledBy: "canonical" }),
  );
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    return originalFetch(input, init);
  }) as typeof fetch;

  const response = await fetch(
    `${baseUrl}/media-cover/Videos/${recording.id}/cover.jpg?rev=new`,
  );
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  assert.deepEqual(body, Buffer.alloc(20,3));
  assert.equal(fetchCalls, 1);
});
