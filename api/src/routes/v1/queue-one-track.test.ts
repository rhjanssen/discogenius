import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("queue-one-track");
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";

const ALBUM = "11111111-1111-4111-8111-111111111111";
const EDITION = "22222222-2222-4222-8222-222222222222";
const TRACK = "33333333-3333-4333-8333-333333333333";
const RECORDING = "44444444-4444-4444-8444-444444444444";
const ARTIST = "55555555-5555-4555-8555-555555555555";

let dbModule: typeof import("../../database.js");
let queueRouter: typeof import("./queue.js").default;
let handleFindTrack: typeof import("../../services/commands/handlers/refresh-handlers.js").handleFindTrack;
let refresh: typeof import("../../services/music/refresh-artist-service.js").RefreshArtistService;
let providers: typeof import("../../services/providers/index.js");
let config: typeof import("../../services/config/config.js");

before(async () => {
  ({ dbModule } = await openActiveSchemaDb());
  queueRouter = (await import("./queue.js")).default;
  ({ handleFindTrack } = await import("../../services/commands/handlers/refresh-handlers.js"));
  refresh = (await import("../../services/music/refresh-artist-service.js")).RefreshArtistService;
  config = await import("../../services/config/config.js");
  providers = await import("../../services/providers/index.js");
  seedCanonicalAlbum(dbModule.db, {
    artistMbid: ARTIST, artistName: "Dire Straits", releaseGroupMbid: ALBUM, releaseMbid: EDITION, title: "Making Movies",
    tracks: [{ trackMbid: TRACK, recordingMbid: RECORDING, title: "Skateaway", position: 3 }],
  });
});

beforeEach(() => {
  dbModule.db.exec(`
    DELETE FROM commands; DELETE FROM DownloadQueue;
    DELETE FROM ProviderTrackMatches; DELETE FROM ProviderEditionMatches; DELETE FROM ProviderItems;
    UPDATE Libraries SET enabled = 1 WHERE name IN ('Stereo', 'Spatial');
  `);
  connect("deezer");
});

/** Only this service has a sign-in; with none, no service has. */
function connect(connectedId: string | null): void {
  for (const provider of providers.streamingProviderManager.getAllStreamingProviders()) {
    provider.getAuthStatus = async () => ({ connected: provider.id === connectedId }) as never;
  }
}

after(() => {
  delete process.env.DISCOGENIUS_DISABLE_DOWNLOADS;
  closeActiveSchemaDb(dbModule, tempDir);
});

async function requestTrack(extra: Record<string, unknown> = {}) {
  const layer = (queueRouter as any).stack.find((entry: any) => entry.route?.path === "/" && entry.route?.methods?.post);
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  await layer.route.stack[0].handle({
    query: {},
    body: {
      type: "track", releaseGroupMbid: ALBUM, canonicalTrackMbid: TRACK, canonicalRecordingMbid: RECORDING,
      title: "Skateaway", artist: "Dire Straits", ...extra,
    },
  }, res);
  return res;
}

function offer(provider: string, providerTrackId: string, qualityClass = "lossless"): void {
  const { providerTrackItemId } = seedAcceptedProviderTrackMatch(dbModule.db, {
    provider, providerEditionId: `${providerTrackId}-album`, providerTrackId, releaseMbid: EDITION, trackMbid: TRACK,
  });
  dbModule.db.prepare(`
    INSERT INTO ProviderItemAudioVariants (provider_item_id, variant_key, quality_class, availability)
    VALUES (?, ?, ?, 'available')
  `).run(providerTrackItemId, qualityClass, qualityClass);
}

const waiting = () => (dbModule.db.prepare("SELECT provider, provider_id, slot, payload FROM DownloadQueue ORDER BY id").all() as
  Array<{ provider: string; provider_id: string; slot: string; payload: string }>).map(({ payload, ...row }) => {
  const { libraryId, canonicalTrackMbid } = JSON.parse(payload);
  const library = dbModule.db.prepare("SELECT name FROM Libraries WHERE id = ?").pluck().get(libraryId);
  return { ...row, library, canonicalTrackMbid };
});

const findCommands = () => (dbModule.db.prepare("SELECT id, name, payload FROM commands WHERE name = 'FindTrack'").all() as
  Array<{ id: number; name: string; payload: string }>).map((row) => ({ ...row, payload: JSON.parse(row.payload) }));

/** Run the queued search; `found` stands for what the services answer. */
async function runSearch(found: () => void): Promise<string[]> {
  const original = { refreshArtist: refresh.refreshArtist, matchArtistProviders: refresh.matchArtistProviders };
  const asked: string[] = [];
  (refresh as any).refreshArtist = async (artistId: string) => { asked.push(artistId); };
  (refresh as any).matchArtistProviders = async () => { found(); };
  try {
    await handleFindTrack(findCommands()[0] as any, { updateCommandDescription: () => undefined } as any);
  } finally {
    Object.assign(refresh, original);
  }
  return asked;
}

test("without a connected service there is nothing to search, and the answer says so", async () => {
  connect(null);
  const response = await requestTrack();
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.message, "Connect a streaming service first.");
  assert.deepEqual(findCommands(), []);
});

test("a track nobody looked up yet is searched for and then downloaded, without following the artist", async () => {
  const response = await requestTrack();
  assert.equal(response.statusCode, 202);
  assert.match(response.body.message, /Searching your streaming services/);
  assert.equal(findCommands().length, 1);
  assert.deepEqual(waiting(), []);

  await requestTrack();
  assert.equal(findCommands().length, 1, "asking twice searches once");

  const asked = await runSearch(() => { offer("deezer", "9001"); });
  assert.deepEqual(asked, [ARTIST]);
  assert.deepEqual(waiting(), [{ provider: "deezer", provider_id: "9001", slot: "stereo", library: "Stereo", canonicalTrackMbid: TRACK }]);
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM LibraryAlbums").pluck().get(), 0);
  assert.equal(dbModule.db.prepare("SELECT COUNT(*) FROM LibraryArtists").pluck().get(), 0);
});

test("a track from a playlist needs no search: without a known source it comes from that playlist's service", async () => {
  const listedAs = { provider: "tidal", providerTrackId: "7009" };
  await requestTrack({ listedAs });
  assert.deepEqual(waiting(), [{ provider: "tidal", provider_id: "7009", slot: "stereo", library: "Stereo", canonicalTrackMbid: TRACK }]);
  assert.deepEqual(findCommands(), []);

  dbModule.db.exec("DELETE FROM DownloadQueue");
  offer("deezer", "9001");
  await requestTrack({ listedAs });
  assert.deepEqual(waiting().map((row) => row.provider_id), ["9001"], "a source that was compared and accepted goes first");

  dbModule.db.exec("DELETE FROM DownloadQueue; DELETE FROM ProviderTrackMatches; DELETE FROM ProviderEditionMatches; DELETE FROM ProviderItems");
  await requestTrack({ listedAs: { provider: "discogenius", providerTrackId: RECORDING } });
  assert.deepEqual([waiting().length, findCommands().length], [0, 1], "a mix of Discogenius itself is no source");
});

test("a search that finds nothing says so and queues nothing", async () => {
  await requestTrack();
  await assert.rejects(runSearch(() => undefined), /None of your streaming services has Skateaway/);
  assert.deepEqual(waiting(), []);
});

test("a known track downloads at once from the most preferred service, also when two of its editions have it", async () => {
  config.updateConfig("streaming", { ...config.getConfigSection("streaming"), provider_priority: ["deezer", "tidal"] });
  offer("tidal", "7001");
  offer("deezer", "9001");
  offer("deezer", "9002");
  const response = await requestTrack();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(waiting().map((row) => [row.provider, row.provider_id, row.library]), [["deezer", "9001", "Stereo"]]);
  assert.deepEqual(findCommands(), []);
});

test("a track that exists in spatial audio only goes to the spatial library, or is refused without one", async () => {
  offer("tidal", "7001", "spatial");
  await requestTrack({ provider: "tidal", providerId: "7001" });
  assert.deepEqual(waiting().map((row) => [row.slot, row.library]), [["spatial", "Spatial"]]);

  dbModule.db.exec("DELETE FROM DownloadQueue; UPDATE Libraries SET enabled = 0 WHERE name = 'Spatial'");
  const refused = await requestTrack({ provider: "tidal", providerId: "7001" });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.body.message, /No enabled library keeps spatial music/);
  assert.deepEqual(waiting(), []);
});

test("a video is not downloaded while music videos are turned off", async () => {
  const response = await requestTrack({ type: "video", provider: "tidal", providerId: "5001" });
  assert.equal(response.statusCode, 409);
  assert.match(response.body.message, /Turn on music videos/);
});
