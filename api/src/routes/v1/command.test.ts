import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-command-route-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.command-route.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let commandRouter: typeof import("./command.js").default;
let queueModule: typeof import("../../services/commands/command-queue-manager.js");
let readWorkersModule: typeof import("../../services/database/read-workers.js");

before(async () => {
  dbModule = await import("../../database.js");
  queueModule = await import("../../services/commands/command-queue-manager.js");
  readWorkersModule = await import("../../services/database/read-workers.js");
  commandRouter = (await import("./command.js")).default;
  dbModule.initDatabase();
  readWorkersModule.startReadWorkers();
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM commands").run();
});

after(() => {
  readWorkersModule.stopReadWorkers();
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

type MockResponse = {
  statusCode: number;
  body: any;
  headers: Record<string, string>;
  status: (code: number) => MockResponse;
  setHeader: (name: string, value: string) => void;
  json: (payload: unknown) => MockResponse;
};

function createMockResponse(): MockResponse {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

function getRootHandler(): (req: any, res: any) => Promise<void> {
  const layer = (commandRouter as any).stack.find((entry: any) => entry.route?.path === "/" && entry.route?.methods?.get);
  assert.ok(layer, "Expected GET / handler on command router");
  return layer.route.stack[0].handle;
}

test("GET /api/v1/command reads live commands and history via read workers with X-Live-Total-Count", async () => {
  const refreshId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.RefreshArtist,
    {
      artistId: "live-artist",
      artistName: "Bastille",
      workflow: "metadata-refresh",
      monitorArtist: false,
      hydrateCatalog: true,
      hydrateAlbumTracks: false,
      scanLibrary: false,
      forceUpdate: false,
    },
    "live-artist",
  );
  const scanId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.RescanFolders,
    {},
    "scan-folders",
  );
  dbModule.db.prepare("UPDATE commands SET status = 'started' WHERE id = ?").run(scanId);

  const insertHistory = dbModule.db.prepare(`
    INSERT INTO commands(name, ref_id, payload, status, progress, created_at, updated_at, completed_at)
    VALUES('RefreshArtist', ?, '{}', 'completed', 100, ?, ?, ?)
  `);
  for (let index = 0; index < 210; index += 1) {
    const stamp = `2099-01-01 12:${String(index % 60).padStart(2, "0")}:00`;
    insertHistory.run(`hist-${index}`, stamp, stamp, stamp);
  }

  const handler = getRootHandler();
  const res = createMockResponse();
  await handler({ query: { limit: "2" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["X-Live-Total-Count"], "2");
  assert.equal(res.body.length, 4);
  const liveIds = res.body.slice(0, 2).map((item: any) => item.id).sort((a: number, b: number) => a - b);
  assert.deepEqual(liveIds, [refreshId, scanId].sort((a, b) => a - b));
  assert.ok(res.body.slice(2).every((item: any) => item.status === "completed"));

  const filtered = createMockResponse();
  await handler({ query: { type: "RefreshArtist", status: "queued", liveLimit: "10" } }, filtered);
  assert.equal(filtered.statusCode, 200);
  assert.equal(filtered.headers["X-Live-Total-Count"], "1");
  assert.equal(filtered.body.length, 1);
  assert.equal(filtered.body[0].id, refreshId);
});
