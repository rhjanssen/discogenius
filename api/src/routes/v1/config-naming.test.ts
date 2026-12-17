import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("config-naming-route");

let dbModule: typeof import("../../database.js");
let configRouter: typeof import("./config.js").default;
let getConfigSection: typeof import("../../services/config/config.js").getConfigSection;

before(async () => {
  ({ dbModule } = await openActiveSchemaDb());
  configRouter = (await import("./config.js")).default;
  ({ getConfigSection } = await import("../../services/config/config.js"));
});

after(() => closeActiveSchemaDb(dbModule, tempDir));

async function post(pathName: string, body: unknown) {
  const layer = (configRouter as any).stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.post);
  assert.ok(layer, `Expected POST ${pathName}`);
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  await layer.route.stack[0].handle({ body }, res);
  return res;
}

test("an unterminated artist folder token is invalid in preview and refused on save", async () => {
  const saved = getConfigSection("naming").artist_folder;
  const template = "{Artist Name}/{Bogus Token";

  const preview = await post("/naming/preview", { artist_folder: template });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.valid, false);
  assert.equal(preview.body.preview, null);
  assert.equal(preview.body.validation.artist_folder.valid, false);
  assert.ok(preview.body.validation.artist_folder.errors.includes("Template has an unmatched { or }."));

  const save = await post("/naming", { artist_folder: template });
  assert.equal(save.statusCode, 400);
  assert.equal(save.body.validation.artist_folder.valid, false);
  assert.equal(getConfigSection("naming").artist_folder, saved);
});

test("an unknown naming token is refused on save", async () => {
  const save = await post("/naming", { video_file: "{Video Title} {Bogus Token}" });
  assert.equal(save.statusCode, 400);
  assert.deepEqual(save.body.validation.video_file.unknownTokens, ["Bogus Token"]);
});
