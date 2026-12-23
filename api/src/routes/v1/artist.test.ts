import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-artist-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.artist-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.JWT_SECRET = "test-secret";

let dbModule: typeof import("../../database.js");
let artistRouter: typeof import("./artist.js").default;

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  artistRouter = (await import("./artist.js")).default;
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM commands").run();
  dbModule.db.prepare("DELETE FROM LibraryArtists").run();
  dbModule.db.prepare("DELETE FROM ArtistMetadata").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function createMockResponse() {
  return {
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

function getHandler(method: "get" | "post", pathName: string): (req: any, res: any) => Promise<void> {
  const layer = (artistRouter as any).stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} ${pathName}`);
  return layer.route.stack[0].handle;
}

test("POST /:artistId/monitor answers 202 with the intake queued, without a catalog round trip", async () => {
  const artistMbid = "1a2b3c4d-0000-4000-8000-00000000b001";
  const { catalogProviderRegistry } = await import("../../services/catalog/index.js");
  const provider = catalogProviderRegistry.getActive();
  const originalGetArtist = provider.getArtist;
  provider.getArtist = (async () => {
    throw new Error("monitor must not fetch the catalog inline");
  }) as typeof provider.getArtist;

  const res = createMockResponse();
  try {
    await getHandler("post", "/:artistId/monitor")({
      params: { artistId: artistMbid },
      body: { name: "Bastille", allLibraries: true },
    }, res);
  } finally {
    provider.getArtist = originalGetArtist;
  }

  assert.equal(res.statusCode, 202, JSON.stringify(res.body));
  assert.equal(res.body.monitored, true);
  assert.equal(res.body.queued, true);
  const queued = dbModule.db.prepare("SELECT name, ref_id FROM commands").all() as Array<{ name: string; ref_id: string }>;
  assert.deepEqual(queued.map((row) => ({ ...row })), [{ name: "RefreshArtist", ref_id: artistMbid }]);
});

test("GET /:artistId/page for an artist outside the library queues nothing", async () => {
  const artistMbid = "1a2b3c4d-0000-4000-8000-00000000b002";
  const { catalogProviderRegistry } = await import("../../services/catalog/index.js");
  const provider = catalogProviderRegistry.getActive();
  const originalGetArtist = provider.getArtist;
  provider.getArtist = (async (mbid: string) => ({
    id: mbid, artistname: "Bakermat", sortname: "Bakermat", images: [{ CoverType: "Poster", Url: "https://x.example/b.jpg" }], Albums: [],
  }) as any) as typeof provider.getArtist;

  const res = createMockResponse();
  try {
    await getHandler("get", "/:artistId/page")({ params: { artistId: artistMbid }, query: { section: "identity" } }, res);
  } finally {
    provider.getArtist = originalGetArtist;
  }

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.artist.name, "Bakermat");
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n, 0);
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS n FROM ArtistMetadata").get() as { n: number }).n, 0);
});
