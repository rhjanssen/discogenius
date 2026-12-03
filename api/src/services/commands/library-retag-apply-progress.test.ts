import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import type { CommandHandlerContext } from "./handlers/handler-context.js";
import type { CommandModelOf } from "./command-model.js";

const { tempDir } = prepareActiveSchemaEnv("library-retag-apply-progress");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let queue: typeof import("./command-queue-manager.js");
let handlers: typeof import("./handlers/library-handlers.js");
let tags: typeof import("../mediafiles/audio-tag-service.js");
let context: typeof import("./command-context.js");

before(async () => {
  database = await openActiveSchemaDb();
  queue = await import("./command-queue-manager.js");
  handlers = await import("./handlers/library-handlers.js");
  tags = await import("../mediafiles/audio-tag-service.js");
  context = await import("./command-context.js");
});
beforeEach(() => {
  database.db.prepare("DELETE FROM commands").run();
});
after(() => closeActiveSchemaDb(database.dbModule, tempDir));

test("library retag apply reports file progress inside the current artist", async (t) => {
  const progressCalls: Array<{ completed: number; total: number }> = [];
  t.mock.method(tags.AudioTagService, "applyByQuery", async (options: { onProgress?: (completed: number, total: number) => void }) => {
    options.onProgress?.(3, 10);
    progressCalls.push({ completed: 3, total: 10 });
    options.onProgress?.(10, 10);
    progressCalls.push({ completed: 10, total: 10 });
    return { retagged: 4, skipped: 6, missing: 0, errors: [] };
  });
  t.mock.method(tags.AudioTagService, "getAffectedArtistIds", () => []);

  const id = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, {
    library: true,
    dryRun: false,
    libraryMaintenance: {
      version: 1,
      kind: "retag",
      mode: "apply",
      artistIds: ["11", "22"],
      cursor: 0,
      checked: 0,
      actionable: 0,
      collisions: 0,
      sample: [],
    },
  });
  const job = queue.CommandQueueManager.claimForExecution(id, "retag-progress", 60_000);
  assert.ok(job);
  assert.equal(job.name, "RetagFiles");

  const descriptions: string[] = [];
  const ctx: CommandHandlerContext = {
    ...context.buildHandlerContext(),
    updateCommandDescription(current, options) {
      if (options.description) descriptions.push(options.description);
      context.buildHandlerContext().updateCommandDescription(current, options);
    },
  };

  let continuation: unknown;
  try {
    await handlers.handleRetagFiles(job as CommandModelOf<"RetagFiles">, ctx);
  } catch (error) {
    continuation = error;
  }
  assert.equal(await context.persistCommandOutcome(job, continuation), "requeued");
  assert.deepEqual(progressCalls, [{ completed: 3, total: 10 }, { completed: 10, total: 10 }]);
  assert.ok(descriptions.some((line) => line === "Retag library apply 1/2 · 3/10 files"), descriptions.join(" | "));
  assert.ok(descriptions.some((line) => line === "Retag library apply 1/2 · 10/10 files"), descriptions.join(" | "));
});
