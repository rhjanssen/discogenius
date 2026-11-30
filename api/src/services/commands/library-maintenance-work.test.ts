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

function claim(workerId: string, payload: Record<string, unknown> = { library: true, dryRun: true }): CommandModelOf<"RenameFiles"> {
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

test("library rename preview walks one artist per turn and keeps the event loop free", async () => {
  const job = claim("rename-one");
  const visited: string[] = [];
  const started: number[] = [];
  const yields = { count: 0 };
  const options = {
    kind: "rename" as const,
    mode: "preview" as const,
    listArtists: () => ["1", "2", "1"],
    onStart: () => { started.push(1); },
    step: async (artistId: string) => {
      visited.push(artistId);
      return {
        checked: 10,
        actionable: artistId === "1" ? 3 : 1,
        collisions: artistId === "1" ? 1 : 0,
        sample: artistId === "1"
          ? [{ artistId, from: "/old/a.flac", to: "/new/a.flac" }]
          : [],
      };
    },
  };

  await checkpoint(job, () => work.runLibraryFileMaintenance(job, handlerContext(yields), options));
  assert.deepEqual(visited, ["1"]);
  assert.equal(started.length, 1);
  assert.equal(yields.count, 1);

  const second = queue.CommandQueueManager.claimForExecution(job.id, "rename-two", 60_000)! as CommandModelOf<"RenameFiles">;
  const finished = await work.runLibraryFileMaintenance(second, handlerContext(yields), {
    ...options,
    listArtists: () => { throw new Error("Artist list must be taken from the checkpoint"); },
    onStart: () => { started.push(2); },
  });
  assert.equal(finished, undefined);
  assert.deepEqual(visited, ["1", "2"]);
  assert.deepEqual(started, [1]);
  assert.equal(yields.count, 2);

  const report = work.readLibraryMaintenanceCommand(job.id, queue.CommandNames.RenameFiles);
  assert.equal(report?.mode, "preview");
  assert.equal(report?.progress?.cursor, 2);
  assert.equal(report?.progress?.total, 2);
  assert.equal(report?.progress?.checked, 20);
  assert.equal(report?.progress?.actionable, 4);
  assert.equal(report?.progress?.collisions, 1);
  assert.deepEqual(report?.sample, [{ artistId: "1", from: "/old/a.flac", to: "/new/a.flac" }]);
  assert.equal(await context.persistCommandOutcome(second, null), "completed");
});

test("an empty library maintenance run finishes in one turn", async () => {
  const job = claim("rename-empty");
  const yields = { count: 0 };
  await work.runLibraryFileMaintenance(job, handlerContext(yields), {
    kind: "rename",
    mode: "preview",
    listArtists: () => [],
    step: async () => { throw new Error("Must not step"); },
  });
  const report = work.readLibraryMaintenanceCommand(job.id, queue.CommandNames.RenameFiles);
  assert.equal(report?.progress?.cursor, 0);
  assert.equal(report?.progress?.total, 0);
  assert.equal(report?.progress?.checked, 0);
  assert.equal(yields.count, 0);
});

test("readLibraryMaintenanceCommand returns apply status for a library apply command", () => {
  const job = claim("rename-apply", { library: true, dryRun: false });
  const report = work.readLibraryMaintenanceCommand(job.id, queue.CommandNames.RenameFiles);
  assert.equal(report?.mode, "apply");
  assert.equal(report?.kind, "rename");
  assert.equal(work.readLibraryMaintenanceCommand(job.id, queue.CommandNames.RetagFiles), null);
});
