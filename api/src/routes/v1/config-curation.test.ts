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

/** Saves the settings and returns the names of the commands that follow. */
async function save(body: Record<string, unknown>): Promise<string[]> {
  const layer = (configRouter as any).stack.find((entry: any) => entry.route?.path === "/curation" && entry.route?.methods?.post);
  let status = 200;
  const res = { status(code: number) { status = code; return this; }, json() { return this; } };
  await layer.route.stack[0].handle({ body }, res);
  assert.equal(status, 200);
  const names = dbModule.db.prepare("SELECT name FROM commands ORDER BY id").pluck().all() as string[];
  dbModule.db.prepare("DELETE FROM commands").run();
  return names;
}

test("turning on music videos or Dolby Atmos looks for them, other changes only curate", async () => {
  assert.deepEqual(await save({ include_videos: true }), ["RefreshMetadata"]);
  assert.deepEqual(await save({ include_videos: true, include_live: true }), ["ApplyCuration"]);
  assert.deepEqual(await save({ include_spatial: true }), ["RefreshMetadata"]);
  assert.deepEqual(await save({ include_spatial: false, include_videos: false }), ["ApplyCuration"]);
});
