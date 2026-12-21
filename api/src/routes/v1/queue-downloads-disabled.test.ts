import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("queue-downloads-disabled");
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";

let dbModule: typeof import("../../database.js");
let queueRouter: typeof import("./queue.js").default;

before(async () => {
  ({ dbModule } = await openActiveSchemaDb());
  queueRouter = (await import("./queue.js")).default;
});

after(() => {
  delete process.env.DISCOGENIUS_DISABLE_DOWNLOADS;
  closeActiveSchemaDb(dbModule, tempDir);
});

async function call(method: "get" | "post", routePath: string) {
  const layer = (queueRouter as any).stack.find((entry: any) => entry.route?.path === routePath && entry.route?.methods?.[method]);
  assert.ok(layer, `Expected ${method.toUpperCase()} ${routePath}`);
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    sendStatus(code: number) { this.statusCode = code; return this; },
  };
  await layer.route.stack[0].handle({ body: {}, query: {} }, res);
  return res;
}

test("with downloads disabled, status says so and pause/resume are refused instead of a silent 204", async () => {
  const status = await call("get", "/status");
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.downloadsDisabled, true);
  assert.equal(status.body.isPaused, false);

  for (const routePath of ["/pause", "/resume"]) {
    const res = await call("post", routePath);
    assert.equal(res.statusCode, 409, routePath);
    assert.match(res.body.error, /DISCOGENIUS_DISABLE_DOWNLOADS=1/);
  }
});
