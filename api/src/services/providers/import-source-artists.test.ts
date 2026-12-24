import assert from "node:assert/strict";
import { test } from "node:test";
import { getImportSourceArtists } from "./import-source-artists.js";
import type { ProviderTrack, StreamingProvider } from "./streaming-provider.js";

const artist = (providerId: string, name: string) => ({ providerId, name });
const track = (title: string, ...artists: Array<ReturnType<typeof artist>>) => ({ title, artist: artists[0], artists }) as ProviderTrack;
const provider = {
  name: "Test service",
  getArtistsForImportSource: async () => [artist("9", "Followed")],
  getTracksForImportSource: async () => [
    track("One", artist("1", "Marshmello"), artist("2", "Bastille")),
    track("Two", artist("2", "Bastille")),
    track("Three", artist("", "No id")),
    track("Four", artist("", "no ID")),
  ],
} as unknown as StreamingProvider;

test("a playlist brings everybody credited on it once, in the order of the list", async () => {
  const artists = await getImportSourceArtists(provider, { category: "playlist", listId: "x" });
  assert.deepEqual(artists.map(({ name }) => name), ["Marshmello", "Bastille", "No id"]);
});

test("followed artists come as the service gives them", async () => {
  assert.deepEqual(await getImportSourceArtists(provider, { category: "followed-artists" }), [artist("9", "Followed")]);
});

test("a source the service does not have is refused by name", async () => {
  await assert.rejects(
    getImportSourceArtists({ ...provider, getTracksForImportSource: undefined }, { category: "mix" }),
    /Test service does not support import source: mix/,
  );
});
