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
