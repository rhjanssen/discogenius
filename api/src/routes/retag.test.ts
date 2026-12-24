import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-retag-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.retag-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let renameRouter: typeof import("./library-files.js").default;
let retagRouter: typeof import("./retag.js").default;

before(async () => {
  dbModule = await import("../database.js");
  retagRouter = (await import("./retag.js")).default;
  dbModule.initDatabase();
  renameRouter = (await import("./library-files.js")).default;
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM commands").run();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

type MockResponse = {
  statusCode: number;
  body: any;
  status: (code: number) => MockResponse;
  json: (payload: unknown) => MockResponse;
};

function createMockResponse(): MockResponse {
  return {
    statusCode: 200,
    body: undefined,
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

function getPostHandler(pathName: string, router = retagRouter): (req: any, res: any) => Promise<void> | void {
  const layer = (router as any).stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.post);
  assert.ok(layer, `Expected POST handler for path ${pathName}`);
  return layer.route.stack[0].handle;
}

test("bulk artist retag queues one RetagArtist command with every selected public id", async () => {
  const handler = getPostHandler("/apply");
  const res = createMockResponse();

  await handler({
    body: {
      applyAll: true,
      artistIds: ["artist-mbid-b", "artist-mbid-a", "artist-mbid-b"],
    },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.queued, true);

  const command = dbModule.db.prepare(`
    SELECT name, ref_id, payload
    FROM commands
    ORDER BY id DESC
    LIMIT 1
  `).get() as { name: string; ref_id: string; payload: string };

  assert.equal(command.name, "RetagArtist");
  assert.equal(command.ref_id, 'retag-artists:["artist-mbid-b","artist-mbid-a"]');
  assert.deepEqual(JSON.parse(command.payload).artistIds, ["artist-mbid-b", "artist-mbid-a"]);
});

test("applyAll retag rejects an unscoped library-wide request", async () => {
  const handler = getPostHandler("/apply");
  const res = createMockResponse();

  await handler({ body: { applyAll: true } }, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.detail, /artistId, artistIds, albumId, or editionId/);
  const commandCount = dbModule.db.prepare("SELECT COUNT(*) AS count FROM commands").get() as { count: number };
  assert.equal(commandCount.count, 0);
});

test("empty and malformed retag or strip selections never expand into a library-wide command", async () => {
  for (const endpoint of ["/apply", "/strip"]) {
    for (const body of [{}, { ids: [] }, { ids: [0] }, { ids: [1, "bad"] }, { ids: "1" }, { ids: [null] }, { ids: [1.5] }]) {
      const res = createMockResponse();
      await getPostHandler(endpoint)({ body }, res);
      assert.equal(res.statusCode, 400, `${endpoint} ${JSON.stringify(body)}`);
      assert.equal((dbModule.db.prepare("SELECT COUNT(*) count FROM commands").get() as { count: number }).count, 0);
    }
  }
});

test("persisted invalid RetagFiles commands fail before catalogue scope or file work is evaluated", async () => {
  const { handleRetagFiles } = await import("../services/commands/handlers/library-handlers.js");
  for (const payload of [{ ids: [] }, {}, { applyAll: true }, { ids: [-1], stripOnly: true }]) {
    await assert.rejects(handleRetagFiles({ name: "RetagFiles", payload } as any, {} as any), /identifiers|scope/);
  }
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) count FROM CommandFileWorkPlans").get() as { count: number }).count, 0);
});


test("malformed rename selections never expand into a library-wide command", async () => {
  for (const body of [{}, { ids: [] }, { ids: ["bad"] }, { ids: [0] }, { ids: [1, "bad"] }, { ids: [1.5] }]) {
    const res = createMockResponse();
    await getPostHandler("/rename/apply", renameRouter)({ body }, res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.equal((dbModule.db.prepare("SELECT COUNT(*) count FROM commands").get() as { count: number }).count, 0);
  }
  const { handleRenameFiles } = await import("../services/commands/handlers/library-handlers.js");
  for (const payload of [{ ids: [] }, {}, { applyAll: true }, { ids: [-1] }]) {
    await assert.rejects(handleRenameFiles({ name: "RenameFiles", payload } as any, {} as any), /identifiers|scope/);
  }
});

function getGetHandler(pathName: string, router = retagRouter): (req: any, res: any) => Promise<void> | void {
  const layer = (router as any).stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.get);
  assert.ok(layer, `Expected GET handler for path ${pathName}`);
  return layer.route.stack[0].handle;
}

test("GET /derivative-sources returns read-only derivative source report (#75)", async () => {
  dbModule.db.prepare(`
    INSERT INTO ProviderItems (id, provider, entity_type, provider_id, title)
    VALUES (9101, 'tidal', 'track', 't-karaoke-9101', 'Track'), (9102, 'tidal', 'release', 'r-karaoke-9102', 'Track (Karaoke Version)')
  `).run();
  dbModule.db.prepare("INSERT INTO ProviderEditionMembers (provider_edition_item_id, member_item_id, medium_position, position) VALUES (9102, 9101, 1, 1)").run();
  dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-9101', 'Artist')").run();
  dbModule.db.prepare("INSERT INTO Albums (id, mbid, title, artist_mbid) VALUES (9101, 'rg-9101', 'Track', 'artist-9101')").run();
  dbModule.db.prepare("INSERT INTO AlbumEditions (id, mbid, release_group_id, title, release_group_mbid, artist_mbid) VALUES (9101, 'rel-9101', 9101, 'Track', 'rg-9101', 'artist-9101')").run();
  dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      id, file_path, relative_path, library_root, filename, extension, file_type, provider_item_id, album_edition_id
    ) VALUES (
      9101, '/tmp/nonexistent-karaoke-9101.flac', 'nonexistent-karaoke-9101.flac', '/tmp', 'nonexistent-karaoke-9101.flac', '.flac', 'track', 9101, 9101
    )
  `).run();

  try {
    const res = createMockResponse();
    await getGetHandler("/derivative-sources")({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.total, 1);
    assert.equal(res.body.items[0].filePath, "/tmp/nonexistent-karaoke-9101.flac");
    assert.equal(res.body.items[0].marker, "karaoke");
  } finally {
    dbModule.db.prepare("DELETE FROM TrackFiles WHERE id = 9101").run();
    dbModule.db.prepare("DELETE FROM Albums WHERE id = 9101").run();
    dbModule.db.prepare("DELETE FROM ArtistMetadata WHERE mbid = 'artist-9101'").run();
    dbModule.db.prepare("DELETE FROM ProviderItems WHERE id IN (9101, 9102)").run();
  }
});

test("an unscoped rename preview is rejected instead of walking the whole library", async () => {
  const res = createMockResponse();
  await getGetHandler("/rename/preview", renameRouter)({ query: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.match(String(res.body.detail), /library-wide rename preview/i);
});

test("the retag preview lists every file of the artist, and needs a scope", async () => {
  const get = async (query: Record<string, string>) => {
    const res = createMockResponse();
    await getGetHandler("/", retagRouter)({ query }, res);
    return res;
  };
  assert.equal((await get({})).statusCode, 400);

  const { getConfigSection, updateConfig } = await import("../services/config/config.js");
  updateConfig("metadata", { ...getConfigSection("metadata"), write_audio_tags_policy: "all_files" });
  dbModule.db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (9001, 'preview-artist', 'Preview Artist')").run();
  const add = dbModule.db.prepare(`
    INSERT INTO TrackFiles (artist_metadata_id, file_path, relative_path, library_root, filename, extension, file_type, library_slot, canonical_recording_mbid)
    VALUES (9001, @path, @name, @root, @name, 'flac', 'track', 'stereo', 'recording-' || @name)
  `);
  for (let index = 0; index < 250; index += 1) add.run({ path: path.join(tempDir, `gone-${index}.flac`), name: `gone-${index}.flac`, root: tempDir });
  assert.equal((await get({ artistId: "preview-artist" })).body.items.length, 250);

  // Retag skips a file it has written before and nobody touched since; so does the preview.
  const { AudioTagService } = await import("../services/mediafiles/audio-tag-service.js");
  const [done] = AudioTagService.getRetagWorkIds({ artistId: "preview-artist" });
  dbModule.db.prepare("UPDATE TrackFiles SET managed_tag_fingerprint = ?, file_size = 1, modified_at = '2026-12-24T00:00:00.000Z' WHERE id = ?")
    .run(AudioTagService.desiredManagedFingerprints([done!]).get(done!), done);
  const left = (await get({ artistId: "preview-artist" })).body.items;
  assert.equal(left.length, 249);
  assert.ok(!left.some((item: { id: number }) => item.id === done));
  assert.equal(AudioTagService.getRetagWorkIds({ artistId: "preview-artist" }).length, 249);
});

test("library rename command status is returned for preview and apply", async () => {
  const queue = await import("../services/commands/command-queue-manager.js");
  const previewId = queue.CommandQueueManager.push(
    queue.CommandNames.RenameFiles,
    { library: true, dryRun: true, title: "Rename library preview" },
  );
  const applyId = queue.CommandQueueManager.push(
    queue.CommandNames.RenameFiles,
    { library: true, dryRun: false, previewCommandId: previewId, title: "Rename library" },
  );

  const previewRes = createMockResponse();
  await getGetHandler("/rename/library/preview", renameRouter)({ query: { commandId: String(previewId) } }, previewRes);
  assert.equal(previewRes.statusCode, 200);
  assert.equal(previewRes.body.mode, "preview");
  assert.equal(previewRes.body.commandId, previewId);

  const applyRes = createMockResponse();
  await getGetHandler("/rename/library/preview", renameRouter)({ query: { commandId: String(applyId) } }, applyRes);
  assert.equal(applyRes.statusCode, 200);
  assert.equal(applyRes.body.mode, "apply");
  assert.equal(applyRes.body.commandId, applyId);
});
