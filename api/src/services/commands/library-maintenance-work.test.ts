import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import type { CommandHandlerContext } from "./handlers/handler-context.js";
import type { CommandModelOf } from "./command-model.js";

const { tempDir } = prepareActiveSchemaEnv("library-maintenance-work");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let queue: typeof import("./command-queue-manager.js");
let work: typeof import("./library-maintenance-work.js");
let context: typeof import("./command-context.js");

before(async () => {
  database = await openActiveSchemaDb();
  queue = await import("./command-queue-manager.js");
  work = await import("./library-maintenance-work.js");
  context = await import("./command-context.js");
});
beforeEach(() => {
  database.db.prepare("DELETE FROM commands").run();
});
after(() => closeActiveSchemaDb(database.dbModule, tempDir));

function claim(workerId: string, payload: Record<string, unknown> = { library: true }): CommandModelOf<"RenameFiles"> {
  const id = queue.CommandQueueManager.push(queue.CommandNames.RenameFiles, payload);
  const job = queue.CommandQueueManager.claimForExecution(id, workerId, 60_000)!;
  assert.equal(job.name, "RenameFiles");
  return job as CommandModelOf<"RenameFiles">;
}

function handlerContext(yields: { count: number }): CommandHandlerContext {
  return {
    updateCommandDescription() {},
    formatArtistPhaseDescription: () => "",
    formatWorkflowCommandLabel: () => "",
    resolveArtistLabel: () => "",
    async yieldToEventLoop() { yields.count += 1; },
  };
}

async function checkpoint(job: CommandModelOf<"RenameFiles">, callback: () => Promise<unknown>) {
  let continuation: unknown;
  try { await callback(); } catch (error) { continuation = error; }
  assert.equal(await context.persistCommandOutcome(job, continuation), "requeued");
  assert.equal(queue.CommandQueueManager.get(job.id)?.status, "queued");
}

test("a library pass takes one artist per turn and resumes after the last one", async () => {
  const job = claim("rename-one");
  const visited: string[] = [];
  const yields = { count: 0 };
  const options = {
    title: "Rename library",
    listArtists: () => ["1", "2", "1"],
    step: async (artistId: string) => {
      visited.push(artistId);
      return { checked: 10, changed: artistId === "1" ? 3 : 1 };
    },
  };

  await checkpoint(job, () => work.runLibraryFileMaintenance(job, handlerContext(yields), options));
  assert.deepEqual(visited, ["1"]);
  assert.equal(yields.count, 1);

  const second = queue.CommandQueueManager.claimForExecution(job.id, "rename-two", 60_000)! as CommandModelOf<"RenameFiles">;
  const descriptions: string[] = [];
  await work.runLibraryFileMaintenance(second, {
    ...handlerContext(yields),
    updateCommandDescription(_job, options) { if (options.description) descriptions.push(options.description); },
  }, {
    ...options,
    listArtists: () => { throw new Error("Artist list must be taken from the checkpoint"); },
  });
  assert.deepEqual(visited, ["1", "2"]);
  assert.equal(descriptions.at(-1), "Rename library finished: 4 of 20 files changed, 2 artists");
  assert.equal(await context.persistCommandOutcome(second, null), "completed");
});

test("an empty library finishes in one turn", async () => {
  const job = claim("rename-empty");
  const yields = { count: 0 };
  await work.runLibraryFileMaintenance(job, handlerContext(yields), {
    title: "Rename library",
    listArtists: () => [],
    step: async () => { throw new Error("Must not step"); },
  });
  assert.equal(yields.count, 0);
});

test("work that failed is not reported as finished", async () => {
  const job = claim("artwork-failed");
  await assert.rejects(work.runLibraryFileMaintenance(job, handlerContext({ count: 0 }), {
    title: "Update library artwork",
    listArtists: () => ["1"],
    step: async () => ({ checked: 5, changed: 3, failed: 2 }),
  }), /Update library artwork incomplete: 2 files failed/);
});

test("a folder scan and the metadata settings go on beside an import, and hold nothing up while they wait", async () => {
  const { CommandManager } = await import("./command.js");
  const { CommandNames } = queue;
  const album = queue.CommandQueueManager.push(CommandNames.DownloadAlbum, { providerId: "1", provider: "tidal" } as never);
  database.db.prepare("UPDATE commands SET status = 'started', progress_phase = 'importing' WHERE id = ?").run(album);
  const scan = { addNewArtists: true };
  assert.deepEqual(CommandManager.canStartCommand(CommandNames.ConfigPrune), { canStart: true });
  assert.deepEqual(CommandManager.canStartCommand(CommandNames.RescanFolders, scan), { canStart: true });

  queue.CommandQueueManager.push(CommandNames.ConfigPrune, {});
  queue.CommandQueueManager.push(CommandNames.RescanFolders, scan);
  database.db.prepare("UPDATE commands SET created_at = datetime('now', '-1 hour') WHERE status = 'queued'").run();
  for (const name of [CommandNames.ImportDownload, CommandNames.EnrichImportedFiles, CommandNames.ConvertLossless]) {
    assert.deepEqual(CommandManager.canStartCommand(name), { canStart: true }, name);
  }
});
