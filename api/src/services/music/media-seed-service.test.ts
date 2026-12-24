import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("media-seed");
const BASTILLE = "7808accb-6395-4b25-858c-678bbb73896b";

let dbModule: typeof import("../../database.js");
before(async () => { ({ dbModule } = await openActiveSchemaDb()); });
after(() => closeActiveSchemaDb(dbModule, tempDir));

test("a video that is added by hand gets the artist of the service, not the artist with that row number", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const { ProviderArtistIdentityService } = await import("../metadata/provider-artist-identity-service.js");
  const { RefreshArtistService } = await import("./refresh-artist-service.js");
  const { MediaSeedService } = await import("./media-seed-service.js");
  const { db } = dbModule;
  const addArtist = db.prepare("INSERT INTO ArtistMetadata (id, mbid, foreign_artist_id, name) VALUES (?, ?, ?, ?)");
  const other = "33333333-3333-4333-8333-333333333333";
  addArtist.run(27, other, other, "Someone Else");
  addArtist.run(1, BASTILLE, BASTILLE, "Bastille");

  streamingProviderManager.registerStreamingProvider({
    id: "seed-test",
    name: "Seed Test",
    capabilities: {},
    getArtist: async (id: string) => ({ providerId: id, name: "Bastille" }),
    getVideo: async (id: string) => ({
      providerId: id, title: "Pompeii", duration: 233, artist: { providerId: "27", name: "Bastille" },
    }),
    getAuthStatus: async () => ({ remoteCatalogAvailable: true }),
  } as any);
  const original = { resolve: ProviderArtistIdentityService.resolve, upsert: RefreshArtistService.upsertMusicBrainzArtist };
  (ProviderArtistIdentityService as any).resolve = async (provider: string, artist: { providerId: string }) => ({
    providerId: artist.providerId, provider, mbid: BASTILLE, status: "verified", confidence: 1, method: "test", evidence: {},
  });
  (RefreshArtistService as any).upsertMusicBrainzArtist = async (mbid: string) => mbid;
  try {
    await MediaSeedService.seedVideo("900", { provider: "seed-test" });
  } finally {
    ProviderArtistIdentityService.resolve = original.resolve;
    RefreshArtistService.upsertMusicBrainzArtist = original.upsert;
  }

  assert.deepEqual(
    db.prepare("SELECT title, artist_mbid FROM Recordings WHERE is_video = 1").all(),
    [{ title: "Pompeii", artist_mbid: BASTILLE }],
  );
});

test("a single track is looked up at any service, unless its download plan already names everything", async () => {
  const { streamingProviderManager } = await import("../providers/index.js");
  const { RefreshArtistService } = await import("./refresh-artist-service.js");
  const { RefreshAlbumService } = await import("./refresh-album-service.js");
  const { ensureMetadataReady } = await import("../download/download-metadata.js");
  const asked: string[] = [];
  streamingProviderManager.registerStreamingProvider({
    id: "seed-track-test", name: "Seed Track Test", capabilities: {},
    getTrack: async (id: string) => {
      asked.push(`track ${id}`);
      return { providerId: id, title: "Pompeii", artist: { providerId: "27", name: "Bastille" }, album: { providerId: "55", title: "Bad Blood" }, raw: { id } };
    },
  } as any);
  const original = { artist: RefreshArtistService.refreshProviderArtist, album: RefreshAlbumService.refreshMetadata };
  RefreshArtistService.refreshProviderArtist = async (id) => { asked.push(`artist ${id}`); return "1"; };
  (RefreshAlbumService as any).refreshMetadata = async (id: string) => { asked.push(`album ${id}`); };
  try {
    await ensureMetadataReady("700", "track", { provider: "seed-track-test", acquisitionPlanId: 5 } as any);
    assert.deepEqual(asked, []);
    await ensureMetadataReady("700", "track", { provider: "seed-track-test" } as any);
    assert.deepEqual(asked, ["track 700", "artist 27", "album 55"]);
  } finally {
    RefreshArtistService.refreshProviderArtist = original.artist;
    RefreshAlbumService.refreshMetadata = original.album;
  }
});
