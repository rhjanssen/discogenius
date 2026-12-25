import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { CommandTrigger } = await import("../../services/commands/command-trigger.js");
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
async function save(body: Record<string, unknown>): Promise<Array<{ name: string; artists: number; manual: boolean }>> {
  const layer = (configRouter as any).stack.find((entry: any) => entry.route?.path === "/curation" && entry.route?.methods?.post);
  let status = 200;
  const res = { status(code: number) { status = code; return this; }, json() { return this; } };
  await layer.route.stack[0].handle({ body }, res);
  assert.equal(status, 200);
  const commands = dbModule.db.prepare("SELECT name, payload, trigger FROM commands ORDER BY id").all() as Array<{ name: string; payload: string; trigger: number }>;
  dbModule.db.prepare("DELETE FROM commands").run();
  return commands.map(({ name, payload, trigger }) => ({ name, artists: JSON.parse(payload).artistIds?.length ?? 0, manual: trigger === CommandTrigger.Manual }));
}

test("turning on music videos looks up those of every artist and leaves the albums, other changes only curate", async () => {
  const artist = dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('artist-1', 'Bastille')").run().lastInsertRowid;
  const checkedToday = () => dbModule.db.prepare("UPDATE LibraryArtists SET metadata_last_checked_at = CURRENT_TIMESTAMP").run();
  dbModule.db.prepare(`
    INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy)
    SELECT id, ?, 'all' FROM Libraries WHERE name = 'Stereo'
  `).run(artist);
  const lookUp = [{ name: "RefreshMetadata", artists: 1, manual: false }];
  const curate = [{ name: "ApplyCuration", artists: 0, manual: true }];

  checkedToday();
  assert.deepEqual(await save({ include_videos: true }), lookUp);
  assert.ok(dbModule.db.prepare("SELECT metadata_last_checked_at FROM LibraryArtists").pluck().get(), "the albums are still up to date");
  checkedToday();
  assert.deepEqual(await save({ include_videos: true, include_live: true }), curate);
  assert.deepEqual(await save({ include_spatial: true }), curate);
  assert.deepEqual(await save({ include_spatial: false, include_videos: false }), curate);
});

test("a library that is turned on follows the same artists as Stereo", async () => {
  const { db } = dbModule;
  await save({ include_spatial: false, include_videos: false });
  db.prepare("DELETE FROM LibraryArtists").run();
  const follow = (name: string, library: string, policy: string, origin = "user") => {
    db.prepare("INSERT OR IGNORE INTO ArtistMetadata (mbid, name) VALUES (?, ?)").run(name, name);
    db.prepare(`
      INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy, library_origin)
      SELECT library.id, artist.id, ?, ? FROM Libraries library, ArtistMetadata artist WHERE library.name = ? AND artist.mbid = ?
    `).run(policy, origin, library, name);
  };
  follow("Bakermat", "Stereo", "all");
  follow("Toto", "Stereo", "none");
  follow("Only one album", "Stereo", "none", "album");
  follow("Toto", "Spatial", "all");
  follow("Unfollowed while Spatial was off", "Spatial", "all");

  await save({ include_spatial: true });
  assert.deepEqual(db.prepare(`
    SELECT artist.name, member.policy FROM LibraryArtists member
    JOIN Libraries library ON library.id = member.library_id AND library.name = 'Spatial'
    JOIN ArtistMetadata artist ON artist.id = member.artist_metadata_id ORDER BY artist.name
  `).all(), [{ name: "Bakermat", policy: "all" }, { name: "Toto", policy: "none" }]);
});
