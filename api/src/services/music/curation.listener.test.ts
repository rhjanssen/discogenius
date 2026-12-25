import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-curation-listener-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let eventsModule: typeof import("../commands/app-events.js");
let commandNamesModule: typeof import("../commands/command-names.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  eventsModule = await import("../commands/app-events.js");
  commandNamesModule = await import("../commands/command-names.js");
  const listenerModule = await import("./curation.listener.js");
  listenerModule.initCurationListeners();
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM commands").run();
});

after(() => {
  eventsModule.appEvents.removeAllListeners();
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Listeners queue behind earlier writers, so an empty write waits for them. */
async function emit(...args: Parameters<typeof eventsModule.appEvents.emit>): Promise<void> {
  eventsModule.appEvents.emit(...args);
  await dbModule.withSqliteWriteGate(() => {}, "test:drain");
}

test("a worker that is writing does not lose the next step of the chain", async () => {
  let free!: () => void;
  const writer = dbModule.withSqliteWriteGateAsyncForTests(() => new Promise<void>((resolve) => { free = resolve; }));
  while (!free) await new Promise((resolve) => setImmediate(resolve));
  const emitted = emit(eventsModule.AppEvent.ARTIST_SCANNED, { artistId: "artist-1", artistName: "Bastille", workflow: "curation" });
  free();
  await Promise.all([writer, emitted]);
  const commands = dbModule.db.prepare("SELECT name FROM commands").all() as Array<{ name: string }>;
  assert.deepEqual(commands.map((command) => command.name), [commandNamesModule.CommandNames.CurateArtist]);
});

test("artist scan completion advances curation priority", async () => {
  await emit(eventsModule.AppEvent.ARTIST_SCANNED, {
    artistId: "artist-1",
    artistName: "Bastille",
    workflow: "monitoring-intake",
    monitoringCycle: "full-cycle",
    skipCuration: false,
    skipMetadataBackfill: false,
    trigger: 2,
    priority: 11,
  });

  const command = dbModule.db.prepare("SELECT name, priority FROM commands ORDER BY id DESC LIMIT 1")
    .get() as { name: string; priority: number };
  assert.equal(command.name, commandNamesModule.CommandNames.CurateArtist);
  assert.equal(command.priority, 12);
});

test("monitoring intake queues a scoped wanted check after curation completes", async () => {
  await emit(eventsModule.AppEvent.ARTIST_CURATED, {
    commandId: 101,
    artistId: "artist-1",
    artistName: "Bastille",
    workflow: "monitoring-intake",
    trigger: 2,
    priority: 12,
  });

  const command = dbModule.db.prepare("SELECT name, priority, payload FROM commands ORDER BY id DESC LIMIT 1")
    .get() as { name: string; priority: number; payload: string };
  assert.equal(command.name, commandNamesModule.CommandNames.DownloadMissing);
  assert.equal(command.priority, 13);
  assert.deepEqual(JSON.parse(command.payload).artistIds, ["artist-1"]);
});

test("concurrent monitoring intake completions retain each artist scope", async () => {
  for (const [index, artistId] of ["artist-1", "artist-2"].entries()) {
    await emit(eventsModule.AppEvent.ARTIST_CURATED, {
      commandId: 201 + index,
      artistId,
      artistName: `Artist ${index + 1}`,
      workflow: "monitoring-intake",
      trigger: 2,
      priority: 12,
    });
  }

  const commands = dbModule.db.prepare(`
    SELECT payload FROM commands
    WHERE name = ?
    ORDER BY id
  `).all(commandNamesModule.CommandNames.DownloadMissing) as Array<{ payload: string }>;
  assert.deepEqual(
    commands.map((command) => JSON.parse(command.payload).artistIds),
    [["artist-1"], ["artist-2"]],
  );
});

test("a whole-library curation leaves its wanted check to the scheduler", async () => {
  await emit(eventsModule.AppEvent.ARTIST_CURATED, {
    commandId: 102,
    artistId: "artist-1",
    artistName: "Bastille",
    workflow: "curation",
    monitoringCycle: "full-cycle",
    trigger: 2,
    priority: 12,
  });

  const count = dbModule.db.prepare("SELECT COUNT(*) AS count FROM commands WHERE name = ?")
    .get(commandNamesModule.CommandNames.DownloadMissing) as { count: number };
  assert.equal(count.count, 0);
});
