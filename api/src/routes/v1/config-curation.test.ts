import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("config-curation-route");

let dbModule: typeof import("../../database.js");
let configRouter: typeof import("./config.js").default;

before(async () => {
  ({ dbModule } = await openActiveSchemaDb());
  configRouter = (await import("./config.js")).default;
});
beforeEach(() => dbModule.db.prepare("DELETE FROM commands").run());
after(() => closeActiveSchemaDb(dbModule, tempDir));

/** Saves the settings and returns the commands that follow. */
async function save(body: Record<string, unknown>): Promise<Array<{ name: string; artists: number }>> {
  const layer = (configRouter as any).stack.find((entry: any) => entry.route?.path === "/curation" && entry.route?.methods?.post);
  let status = 200;
  const res = { status(code: number) { status = code; return this; }, json() { return this; } };
  await layer.route.stack[0].handle({ body }, res);
  assert.equal(status, 200);
  const commands = dbModule.db.prepare("SELECT name, payload FROM commands ORDER BY id").all() as Array<{ name: string; payload: string }>;
  dbModule.db.prepare("DELETE FROM commands").run();
  return commands.map(({ name, payload }) => ({ name, artists: JSON.parse(payload).artistIds?.length ?? 0 }));
}

test("turning on music videos or Dolby Atmos looks them up for every artist, other changes only curate", async () => {
  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-1', 'Bastille')").run().lastInsertRowid;
  const checkedToday = () => dbModule.db.prepare("UPDATE LibraryArtists SET metadata_last_checked_at = CURRENT_TIMESTAMP").run();
  dbModule.db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy)
    SELECT id, ?, 'all' FROM Libraries WHERE name = 'Stereo'
  `).run(artist);
  const lookUp = [{ name: "RefreshMetadata", artists: 1 }];
  const curate = [{ name: "ApplyCuration", artists: 0 }];

  checkedToday();
  assert.deepEqual(await save({ include_videos: true }), lookUp);
  checkedToday();
  assert.deepEqual(await save({ include_videos: true, include_live: true }), curate);
  assert.deepEqual(await save({ include_spatial: true }), lookUp);
  checkedToday();
  assert.deepEqual(await save({ include_spatial: false, include_videos: false }), curate);
});
