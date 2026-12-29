import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../test-support/active-schema-fixture.js";
import { seedScaleFixture } from "../test-support/scale-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("search-scale");
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";

const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

const searchRouter = (await import("./search.js")).default;
// Preload the read-query registry before the latency timer, matching server boot.
await import("../services/database/read-queries.js");
const { catalogProviderRegistry } = await import("../services/catalog/index.js");

type SearchBody = { results: Record<"artists" | "albums" | "tracks" | "videos", Array<{ name: string; in_library: boolean }>> };

async function localSearch(query: string): Promise<{ status: number; body: SearchBody; ms: number }> {
  const layer = (searchRouter as any).stack.find((entry: any) => entry.route?.path === "/" && entry.route?.methods?.get);
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  const startedAt = performance.now();
  await layer.route.stack[0].handle({ query: { query, type: "artists,albums,tracks,videos", limit: "10" } }, res);
  return { status: res.statusCode, body: res.body, ms: performance.now() - startedAt };
}

test("local search on the 168k fixture returns library artists by exact and prefix match in under 150 ms", async () => {
  const summary = seedScaleFixture(db);
  assert.equal(summary.trackFiles, 168_000);

  const provider = catalogProviderRegistry.getActive();
  const originalSearch = provider.search;
  provider.search = async () => {
    throw new Error("local search must not call the remote catalog");
  };

  try {
    const exact = await localSearch("Artist 0042");
    assert.equal(exact.status, 200);
    assert.deepEqual(exact.body.results.artists.map(({ name, in_library }) => [name, in_library]), [["Artist 0042", true]]);
    assert.ok(exact.ms < 150, `exact local search took ${exact.ms.toFixed(1)} ms`);

    const prefix = await localSearch("Artist 004");
    assert.equal(prefix.status, 200);
    assert.deepEqual(
      prefix.body.results.artists.map(({ name }) => name).sort(),
      Array.from({ length: 10 }, (_, index) => `Artist 004${index}`),
    );
    assert.ok(prefix.body.results.artists.every((artist) => artist.in_library));
    assert.ok(prefix.ms < 150, `prefix local search took ${prefix.ms.toFixed(1)} ms`);
  } finally {
    provider.search = originalSearch;
  }
});
