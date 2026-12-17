import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeActiveSchemaDb, openActiveSchemaDb, prepareActiveSchemaEnv } from "../test-support/active-schema-fixture.js";
import { seedScaleFixture } from "../test-support/scale-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("library-list-scale");
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";
// Building the projection over 140k monitored tracks is setup, not the read under test.
process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER ??= "20";

const { db, dbModule } = await openActiveSchemaDb();
after(() => closeActiveSchemaDb(dbModule, tempDir));

const { listTracks } = await import("../services/music/track-query-service.js");
const { TrackLibraryIndexService } = await import("../services/music/track-library-index-service.js");

const SORTS = ["popularity", "releaseDate", "name", "scannedAt"] as const;
const DEEP_OFFSET = 120_000;

function monitoredPage(sort: string, dir: "ASC" | "DESC", offset: number, limit = 50) {
  return listTracks({ limit, offset, monitored: true, sort, dir, libraryFilter: "all" });
}

// Best of three: the first run also pays statement preparation.
function fastestMs(run: () => unknown): number {
  let best = Infinity;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const startedAt = performance.now();
    run();
    best = Math.min(best, performance.now() - startedAt);
  }
  return best;
}

test("monitored Tracks pages on the 168k fixture are served in under 50 ms at any offset", async () => {
  const summary = seedScaleFixture(db);
  assert.equal(summary.trackFiles, 168_000);
  const { rows } = await TrackLibraryIndexService.rebuildGated();
  assert.ok(rows > DEEP_OFFSET + 50, `expected more than ${DEEP_OFFSET + 50} monitored tracks, indexed ${rows}`);

  for (const sort of SORTS) {
    for (const offset of [0, DEEP_OFFSET]) {
      const page = monitoredPage(sort, "DESC", offset);
      assert.equal(page.items.length, 50, `${sort} @${offset}`);
      assert.equal(page.total, rows);
      const ms = fastestMs(() => monitoredPage(sort, "DESC", offset));
      assert.ok(ms < 50, `${sort} page at offset ${offset} took ${ms.toFixed(1)} ms`);
    }
  }
});

test("deep Tracks pages are contiguous slices of one stable order", () => {
  for (const sort of SORTS) {
    for (const dir of ["DESC", "ASC"] as const) {
      const wide = monitoredPage(sort, dir, DEEP_OFFSET - 25, 100).items.map((track) => track.id);
      const page = monitoredPage(sort, dir, DEEP_OFFSET).items.map((track) => track.id);
      assert.deepEqual(page, wide.slice(25, 75), `${sort} ${dir}`);
      assert.equal(new Set(wide).size, 100, `${sort} ${dir} repeats a track`);
    }
  }

  const popular = monitoredPage("popularity", "DESC", DEEP_OFFSET, 200).items.map((track) => Number((track as { popularity?: number }).popularity ?? 0));
  assert.deepEqual(popular, [...popular].sort((a, b) => b - a));
  const names = monitoredPage("name", "ASC", DEEP_OFFSET, 200).items.map((track) => track.title);
  assert.deepEqual(names, [...names].sort());
});
