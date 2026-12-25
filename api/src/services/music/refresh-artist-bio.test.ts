import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("artist-pages");
const { db, dbModule } = await openActiveSchemaDb();
const { resolveProviderArtistIds } = await import("./refresh-artist-bio.js");
const { storeProviderArtistMatch } = await import("./refresh-artist-match.js");
const { ProviderArtistIdentityService } = await import("../metadata/provider-artist-identity-service.js");
const { ProviderRateLimitError } = await import("../providers/provider-request-state.js");

const MBID = "a41ac10f-0a56-4672-9161-b83f9b223559";
const OWN_ALBUMS = ["Moondance", "Astral Weeks", "Tupelo Honey"];
const originalResolve = ProviderArtistIdentityService.resolve;

function deezer(pages: Record<string, string[]>, found: Array<{ providerId: string; name: string }> = []) {
  const listed: string[] = [];
  return {
    listed,
    id: "deezer",
    name: "Deezer",
    search: async () => ({ artists: found }),
    getArtistAlbums: async (id: string) => {
      listed.push(id);
      return (pages[id] ?? []).map((title, index) => ({ providerId: `${id}-${index}`, title }));
    },
  } as any;
}

const link = (...ids: string[]) => db.prepare("UPDATE ArtistMetadata SET links = ? WHERE mbid = ?")
  .run(JSON.stringify(ids.map((id) => ({ type: "deezer", target: `https://www.deezer.com/artist/${id}` }))), MBID);
const foundByName = (id: string) =>
  storeProviderArtistMatch({ id: "deezer" } as any, MBID, { providerId: id, name: "Van Morrison" } as any, "probable");
const pagesOf = (provider: any) => resolveProviderArtistIds(provider, MBID, MBID);

beforeEach(() => {
  for (const table of ["ProviderItems", "Albums", "ArtistMetadata"]) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Van Morrison')").run(MBID);
  OWN_ALBUMS.forEach((title, index) => db.prepare("INSERT INTO Albums (mbid, artist_mbid, title) VALUES (?, ?, ?)")
    .run(`00000000-0000-4000-8000-00000000000${index}`, MBID, title));
  ProviderArtistIdentityService.resolve = async () => ({ mbid: MBID, status: "probable", confidence: 0.8, method: "test" });
});

after(() => {
  ProviderArtistIdentityService.resolve = originalResolve;
  closeActiveSchemaDb(dbModule, tempDir);
});

test("the page MusicBrainz links to replaces a namesake, and stays", async () => {
  foundByName("7437275");
  link("582");
  const provider = deezer({ 7437275: ["Something Else"], 582: OWN_ALBUMS });

  assert.deepEqual(await pagesOf(provider), ["582"]);
  assert.deepEqual(provider.listed.sort(), ["582", "7437275"]);
  assert.deepEqual(await pagesOf(provider), ["582"]);
  assert.equal(provider.listed.length, 2, "the choice is made once");
});

test("a wrong link does not replace the page that has the albums", async () => {
  foundByName("10");
  link("11");
  const provider = deezer({ 10: OWN_ALBUMS, 11: ["Another Band"] });

  assert.deepEqual(await pagesOf(provider), ["10"]);
  assert.deepEqual(await pagesOf(provider), ["10"]);
  assert.equal(provider.listed.length, 2, "the choice is made once");
});

test("a page the user added goes together with the linked page", async () => {
  foundByName("10");
  db.prepare("UPDATE ProviderArtistMatches SET decision_source = 'manual', method = 'manual'").run();
  link("11");
  const provider = deezer({ 11: OWN_ALBUMS });

  assert.deepEqual(await pagesOf(provider), ["10", "11"]);
  assert.deepEqual(provider.listed, []);
});

test("a service that does not answer changes nothing", async () => {
  foundByName("10");
  link("11");
  const provider = deezer({});
  provider.getArtistAlbums = async () => { throw new Error("timeout"); };

  assert.deepEqual(await pagesOf(provider), ["10"]);
  assert.deepEqual(await pagesOf(deezer({ 10: [], 11: OWN_ALBUMS })), ["11"], "and the next refresh compares again");
});

test("a service that is out of requests has not said that the artist is not there", async () => {
  const provider = deezer({ 10: OWN_ALBUMS }, [{ providerId: "10", name: "Van Morrison" }]);
  const { search } = provider;
  provider.search = async () => { throw new ProviderRateLimitError("deezer", Date.now() + 60_000); };
  await assert.rejects(pagesOf(provider), ProviderRateLimitError);

  provider.search = search;
  assert.deepEqual(await pagesOf(provider), ["10"]);
});

test("of several artists with the same name, the one with the artist's albums is chosen", async () => {
  const provider = deezer(
    { 1: ["Other"], 2: ["Moondance", "Tupelo Honey (Remastered)"] },
    [{ providerId: "1", name: "Van Morrison" }, { providerId: "2", name: "Van Morrison" }],
  );

  assert.deepEqual(await pagesOf(provider), ["2"]);
});

test("a namesake that took the page gives it back", async () => {
  const namesake = "2a048bef-a1c1-4003-8545-6c10e994aed7";
  db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, 'Van Morrison')").run(namesake);
  storeProviderArtistMatch({ id: "deezer" }, namesake, { providerId: "2", name: "Van Morrison" }, "probable");
  ProviderArtistIdentityService.resolve = originalResolve;
  const provider = deezer({ 2: OWN_ALBUMS }, [{ providerId: "2", name: "Van Morrison" }]);

  assert.deepEqual(await pagesOf(provider), ["2"]);
  assert.deepEqual(await resolveProviderArtistIds(provider, namesake, namesake), []);
});
