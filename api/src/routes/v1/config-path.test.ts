import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("config-path-route");

let dbModule: typeof import("../../database.js");
let configRouter: typeof import("./config.js").default;
let getConfigSection: typeof import("../../services/config/config.js").getConfigSection;

before(async () => {
  ({ dbModule } = await openActiveSchemaDb());
  configRouter = (await import("./config.js")).default;
  ({ getConfigSection } = await import("../../services/config/config.js"));
});

after(() => {
  delete process.env.VIDEO_PATH;
  closeActiveSchemaDb(dbModule, tempDir);
});

async function call(method: "get" | "post", body?: unknown) {
  const layer = (configRouter as any).stack.find((entry: any) => entry.route?.path === "/path" && entry.route?.methods?.[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} /path`);
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  await layer.route.stack[0].handle({ body }, res);
  return res;
}

test("a relative library path is refused and the saved path is kept", async () => {
  const saved = getConfigSection("path").music_path;

  const res = await call("post", { music_path: "library/music" });

  assert.equal(res.statusCode, 400);
  assert.match(res.body.detail, /music_path must be an absolute path/);
  assert.equal(getConfigSection("path").music_path, saved);
});

test("downloads go to a saved library path at once and after a restart", async () => {
  const spatialRoot = () => (dbModule.db.prepare("SELECT root_path FROM Libraries WHERE name = 'Spatial'").get() as { root_path: string }).root_path;

  const res = await call("post", { spatial_path: "/data/spatial" });

  assert.equal(res.statusCode, 200);
  assert.equal(getConfigSection("path").spatial_path, "/data/spatial");
  assert.equal(spatialRoot(), "/data/spatial");

  dbModule.initDatabase();
  assert.equal(spatialRoot(), "/data/spatial");
});

test("a path set by its environment variable is reported as an override and cannot be changed", async () => {
  process.env.VIDEO_PATH = "/mnt/videos";
  try {
    const read = await call("get");
    assert.equal(read.statusCode, 200);
    assert.deepEqual(read.body.env_overrides, {
      video_path: { variable: "VIDEO_PATH", effective_path: "/mnt/videos" },
    });

    const saved = getConfigSection("path").video_path;
    const write = await call("post", { video_path: "/data/videos" });
    assert.equal(write.statusCode, 400);
    assert.match(write.body.detail, /VIDEO_PATH environment variable/);
    assert.equal(getConfigSection("path").video_path, saved);
  } finally {
    delete process.env.VIDEO_PATH;
  }

  const read = await call("get");
  assert.deepEqual(read.body.env_overrides, {});
});

test("the free space to keep is saved, and less than nothing is refused", async () => {
  assert.equal((await call("post", { minimum_free_space_gb: 250 })).statusCode, 200);
  assert.equal(getConfigSection("path").minimum_free_space_gb, 250);

  assert.equal((await call("post", { minimum_free_space_gb: -1 })).statusCode, 400);
  assert.equal(getConfigSection("path").minimum_free_space_gb, 250);
});
