import assert from "node:assert/strict";
import { test } from "node:test";

import { ServarrMetadataCatalogProvider } from "./servarr-metadata-catalog-provider.js";
import type {
  LidarrArtist,
  LidarrReleaseGroupDetail,
} from "./catalog-provider.js";

function makeArtist(): LidarrArtist {
  return {
    id: "artist-mbid",
    artistname: "Test Artist",
    sortname: "Artist, Test",
    type: "Group",
    images: [],
    Albums: [
      { Id: "rg-1", Title: "First", Type: "Album", SecondaryTypes: [], ReleaseDate: "2001-01-01" },
      { Id: "", Title: "No Id — should be dropped" },
      { Id: "rg-2", Title: "Second", Type: "EP", SecondaryTypes: ["Live"], ReleaseDate: "2002-02-02" },
    ],
  };
}

function makeGroupDetail(): LidarrReleaseGroupDetail {
  return {
    id: "rg-1",
    artistid: "artist-mbid",
    title: "First",
    type: "Album",
    Releases: [
      { Id: "rel-1", Title: "First (US)", Status: "Official", Country: ["US"], Label: [], Media: [], ReleaseDate: "2001-01-01", TrackCount: 10, Disambiguation: "", Tracks: [] },
      { Id: "rel-2", Title: "First (EU)", Status: "Official", Country: ["GB"], Label: [], Media: [], ReleaseDate: "2001-03-01", TrackCount: 10, Disambiguation: "", Tracks: [] },
    ],
  };
}

/** Records each delegated call so we can assert the adapter is a thin pass-through. */
function spyService(overrides: Partial<Record<string, (...args: any[]) => any>> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record = (method: string, value: unknown) => (...args: unknown[]) => {
    calls.push({ method, args });
    return value;
  };
  const service = {
    getArtistInfo: overrides.getArtistInfo ?? record("getArtistInfo", makeArtist()),
    getAlbumInfo: overrides.getAlbumInfo ?? record("getAlbumInfo", makeGroupDetail()),
    searchForNewArtist: overrides.searchForNewArtist ?? record("searchForNewArtist", [makeArtist()]),
    searchForNewAlbum: overrides.searchForNewAlbum ?? record("searchForNewAlbum", Promise.resolve([{ ...makeGroupDetail(), artistid: "artist-mbid", artists: [{ id: "artist-mbid", artistname: "Test Artist" }] }])),
  };
  return { service, calls };
}

test("getArtist delegates straight to service.getArtistInfo", async () => {
  const { service, calls } = spyService();
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const artist = await provider.getArtist("artist-mbid");
  assert.equal(artist.artistname, "Test Artist");
  assert.deepEqual(calls.map((c) => c.method), ["getArtistInfo"]);
  assert.deepEqual(calls[0].args, ["artist-mbid"]);
});

test("getArtistReleaseGroups derives matcher groups + drops idless albums", async () => {
  const { service } = spyService();
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const groups = await provider.getArtistReleaseGroups("artist-mbid");
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((g) => g.mbid), ["rg-1", "rg-2"]);
  assert.equal(groups[1].primaryType, "EP");
  assert.deepEqual(groups[1].secondaryTypes, ["Live"]);
  assert.equal(groups[0].firstReleaseDate, "2001-01-01");
});

test("getReleaseGroup delegates to service.getAlbumInfo", async () => {
  const { service, calls } = spyService();
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const detail = await provider.getReleaseGroup("rg-1");
  assert.equal(detail.title, "First");
  assert.equal(detail.Releases.length, 2);
  assert.equal(calls[0].method, "getAlbumInfo");
});

test("getReleaseWithTracks returns null (Servarr Metadata Server has no /release endpoint)", async () => {
  const { service, calls } = spyService();
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const release = await provider.getReleaseWithTracks("rel-1");
  assert.equal(release, null);
  assert.equal(calls.length, 0);
});

test("getReleaseWithTracksInGroup projects a release out of its group", async () => {
  const { service } = spyService();
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const release = await provider.getReleaseWithTracksInGroup("rg-1", "rel-2");
  assert.ok(release);
  assert.equal(release!.Title, "First (EU)");
  const missing = await provider.getReleaseWithTracksInGroup("rg-1", "rel-missing");
  assert.equal(missing, null);
});

test("search names the artist of each album it finds", async () => {
  const { service, calls } = spyService();
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const results = await provider.search("test", { limit: 7 });
  assert.equal(results.artists.length, 1);
  assert.deepEqual(results.releaseGroups?.map((album) => album.artistName), ["Test Artist"]);
  const methods = calls.map((c) => c.method).sort();
  assert.deepEqual(methods, ["searchForNewAlbum", "searchForNewArtist"]);
  // limit threaded through to both
  assert.deepEqual(calls.find((c) => c.method === "searchForNewArtist")?.args, ["test", 7]);
});

test("naming an artist does not fetch the album answer", async () => {
  const { service, calls } = spyService();
  await new ServarrMetadataCatalogProvider(service as any).search("test", { artistsOnly: true });
  assert.deepEqual(calls.map((call) => call.method), ["searchForNewArtist"]);
});

test("search tolerates a failing album search (degrades to artists only)", async () => {
  const { service } = spyService({
    searchForNewAlbum: async () => {
      throw new Error("boom");
    },
  });
  const provider = new ServarrMetadataCatalogProvider(service as any);
  const results = await provider.search("test");
  assert.equal(results.artists.length, 1);
  assert.deepEqual(results.raw, []);
});

test("exposes stable id/name", () => {
  const provider = new ServarrMetadataCatalogProvider(spyService().service as any);
  assert.equal(provider.id, "servarr-metadata");
  assert.ok(provider.name.length > 0);
});

test("getArtistLocaleAliases fetches MusicBrainz locale aliases in online catalog mode (#79)", async () => {
  const mbid = "9ddd7abc-9e1b-471d-8031-583bc6bc8be9";
  const requestedUrls: string[] = [];
  const provider = new ServarrMetadataCatalogProvider(
    spyService().service as any,
    (async (url: string | URL) => {
      requestedUrls.push(String(url));
      return new Response(JSON.stringify({
        aliases: [
          { name: "Pyotr Ilyich Tchaikovsky", "sort-name": "Tchaikovsky, Pyotr Ilyich", locale: "en", primary: true, type: "Artist name" },
          { name: "Tchaikovsky", locale: "", primary: false, type: "Search hint" },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
  );

  const aliases = await provider.getArtistLocaleAliases([mbid]);
  assert.equal(requestedUrls.length, 1);
  assert.match(requestedUrls[0], /musicbrainz\.org\/ws\/2\/artist\/9ddd7abc-9e1b-471d-8031-583bc6bc8be9\?inc=aliases&fmt=json/);
  assert.deepEqual(aliases.get(mbid), [
    {
      name: "Pyotr Ilyich Tchaikovsky",
      sortName: "Tchaikovsky, Pyotr Ilyich",
      locale: "en",
      primaryForLocale: true,
      type: "Artist name",
    },
  ]);
});

test("getArtistLocaleAliases sends dynamic User-Agent, retries 503 with Retry-After, and skips retrying 404", async () => {
  const mbid = "11111111-1111-4111-8111-111111111111";
  const userAgents: string[] = [];
  let calls503 = 0;
  const provider503 = new ServarrMetadataCatalogProvider(
    spyService().service as any,
    (async (_url: string | URL, init?: RequestInit) => {
      userAgents.push(String((init?.headers as Record<string, string>)?.["User-Agent"] || ""));
      calls503 += 1;
      if (calls503 === 1) {
        return new Response("busy", { status: 503, headers: { "Retry-After": "0" } });
      }
      return new Response(JSON.stringify({
        aliases: [{ name: "Alias OK", locale: "en", primary: true }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
  );
  const res = await provider503.getArtistLocaleAliases([mbid]);
  assert.equal(calls503, 2);
  assert.equal(res.get(mbid)?.[0]?.name, "Alias OK");
  assert.ok(userAgents[0] && !userAgents[0].startsWith("Discogenius/1.0"), `expected dynamic User-Agent, got ${userAgents[0]}`);

  let calls404 = 0;
  const provider404 = new ServarrMetadataCatalogProvider(
    spyService().service as any,
    (async () => {
      calls404 += 1;
      return new Response("missing", { status: 404 });
    }) as typeof fetch,
  );
  await provider404.getArtistLocaleAliases([mbid]);
  assert.equal(calls404, 1, "404 must not be retried");
});
