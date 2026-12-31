import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
const { tempDir } = prepareActiveSchemaEnv("command-cancel");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let queue: typeof import("./command-queue-manager.js");
let control: typeof import("./command-control-service.js");
let pool: typeof import("./worker/command-worker-pool.js").CommandWorkerPool;
let executor: typeof import("./command-executor.js").CommandExecutor;
let context: typeof import("./command-context.js");
before(async () => {
    database = await openActiveSchemaDb();
    queue = await import("./command-queue-manager.js");
    control = await import("./command-control-service.js");
    pool = (await import("./worker/command-worker-pool.js")).CommandWorkerPool;
    executor = (await import("./command-executor.js")).CommandExecutor;
    context = await import("./command-context.js");
});
beforeEach(() => {
    database.db.prepare("DELETE FROM commands").run();
    database.db.prepare("DELETE FROM runtime_controls").run();
});
after(() => closeActiveSchemaDb(database.dbModule, tempDir));

test("disk cancellation keeps ownership until the work unit settles and prevents continuation", async () => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.RenameFiles, { ids: [1] });
    const job = queue.CommandQueueManager.claimForExecution(id, "cancel-owner", 60_000)!;
    const realAbort = pool.abortCommandAndWait;
    pool.abortCommandAndWait = async () => { throw new Error("Must not terminate a file writer"); };
    try {
        assert.equal(await control.cancelNonDownloadCommand(id), true);
        assert.equal(queue.CommandQueueManager.get(id)?.status, "started");
        assert.equal(queue.CommandQueueManager.get(id)?.payload.cancelRequested, true);
        const manager = (await import("./command.js")).CommandManager;
        assert.equal(manager.canStartCommand("RetagFiles").canStart, true, "folder-scoped retag runs beside rename");
        assert.equal(manager.canStartCommand("CleanupTempFiles").canStart, false);
        const ctx = await import("./command-context.js");
        const { CommandContinuation } = await import("./command-continuation.js");
        assert.equal(await ctx.persistCommandOutcome(job, new CommandContinuation({ renameWork: { version: 1 } })), "cancelled");
        assert.equal(queue.CommandQueueManager.get(id)?.status, "cancelled");
        assert.equal(manager.canStartCommand("RetagFiles").canStart, true);
        queue.CommandQueueManager.retry(id);
        assert.equal(queue.CommandQueueManager.get(id)?.payload.cancelRequested, undefined);
    } finally { pool.abortCommandAndWait = realAbort; }
});

test("non-file cancellation retains the command reservation until worker exit", async () => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.CheckHealth, {});
    queue.CommandQueueManager.claimForExecution(id, "non-file-cancel", 60_000);
    const realAbort = pool.abortCommandAndWait;
    let release!: () => void;
    pool.abortCommandAndWait = async () => new Promise<void>(resolve => { release = resolve; });
    try {
        const cancelled = control.cancelNonDownloadCommand(id);
        assert.equal(queue.CommandQueueManager.get(id)?.status, "started");
        release();
        assert.equal(await cancelled, true);
        assert.equal(queue.CommandQueueManager.get(id)?.status, "cancelled");
    } finally { pool.abortCommandAndWait = realAbort; }
});

test("non-download cancellation cannot retire a dedicated download's ownership", async () => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "test" });
    queue.CommandQueueManager.claimForExecution(id, "download-owner", 60_000);
    await assert.rejects(control.cancelNonDownloadCommand(id), /download processor/);
    assert.equal(queue.CommandQueueManager.get(id)?.status, "started");
});

async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 300 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(done());
}

test("while background work is paused nothing starts, also after a restart, and it goes on afterwards", async () => {
    await control.pauseBackgroundWork();
    const id = queue.CommandQueueManager.push(queue.CommandNames.CheckHealth, {});
    try {
        await executor.start();
        await new Promise(resolve => setTimeout(resolve, 700));
        assert.equal(queue.CommandQueueManager.get(id)?.status, "queued");
        await control.resumeBackgroundWork();
        await until(() => queue.CommandQueueManager.get(id)?.status === "completed");
    } finally { executor.stop(); }
});

test("pausing puts a running refresh back in the queue without spending an attempt", async (t) => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.RefreshArtist, { artistId: "artist" } as never, "artist");
    queue.CommandQueueManager.claimForExecution(id, "refresh-owner", 60_000);
    const abort = t.mock.method(pool, "abortCommandAndWait", async () => {});
    await control.pauseBackgroundWork();
    const row = queue.CommandQueueManager.get(id)!;
    assert.deepEqual([row.status, row.attempt, row.error], ["queued", 0, null]);
    assert.deepEqual(abort.mock.calls[0].arguments.slice(0, 2), [id, "refresh-owner"]);
});

test("a running file command is not killed by a pause: it stops at its next safe point and waits", async (t) => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.ConvertLossless, {});
    const job = queue.CommandQueueManager.claimForExecution(id, "convert-owner", 60_000)!;
    assert.equal(queue.CommandQueueManager.stopRequested(id), false);
    const abort = t.mock.method(pool, "abortCommandAndWait", async () => {});
    await control.pauseBackgroundWork();
    assert.equal(abort.mock.callCount(), 0);
    assert.equal(queue.CommandQueueManager.get(id)?.status, "started");
    assert.equal(queue.CommandQueueManager.stopRequested(id), true);
    assert.equal(await context.persistCommandOutcome(job, new Error("Lossless storage pass cancelled")), "requeued");
    assert.equal(queue.CommandQueueManager.get(id)?.status, "queued");
});

test("cancelling a conversion lets it finish the file it is writing", async (t) => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.ConvertLossless, {});
    queue.CommandQueueManager.claimForExecution(id, "convert-owner", 60_000);
    const abort = t.mock.method(pool, "abortCommandAndWait", async () => {});
    assert.equal(await control.cancelNonDownloadCommand(id), true);
    assert.equal(abort.mock.callCount(), 0);
    assert.equal(queue.CommandQueueManager.get(id)?.status, "started");
    assert.equal(queue.CommandQueueManager.stopRequested(id), true);
});

test("a command cancelled while background work is paused does not come back", async () => {
    const id = queue.CommandQueueManager.push(queue.CommandNames.ConvertLossless, {});
    const job = queue.CommandQueueManager.claimForExecution(id, "convert-owner", 60_000)!;
    await control.pauseBackgroundWork();
    await control.cancelNonDownloadCommand(id);
    assert.equal(await context.persistCommandOutcome(job, new Error("Lossless storage pass cancelled")), "cancelled");
});

test("a finished download is imported while background work is paused, also with a manual move waiting", async () => {
    const download = queue.CommandQueueManager.push(queue.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album" });
    queue.CommandQueueManager.claimForExecution(download, "download-owner", 60_000);
    const move = queue.CommandQueueManager.push(queue.CommandNames.MoveArtist, { artistId: "artist" } as never);
    database.db.prepare("UPDATE commands SET trigger = 1, priority = 2 WHERE id = ?").run(move);
    assert.equal(queue.CommandQueueManager.claimImportForExecution(download, "download-owner"), false);
    await control.pauseBackgroundWork();
    assert.equal(queue.CommandQueueManager.claimImportForExecution(download, "download-owner"), true);
});

test("only one heavy library file pass runs at a time without making it globally exclusive", async () => {
    const { CommandManager } = await import("./command.js");
    const passes = [
        queue.CommandNames.ConvertLossless,
        queue.CommandNames.ReconcileLyrics,
        queue.CommandNames.BackfillReplayGain,
        queue.CommandNames.CheckFlacCompression,
    ] as const;

    for (const pass of passes) {
        assert.equal(CommandManager.getDefinition(pass).isExclusive, false, `${pass} must not be exclusive`);
    }

    const convertId = queue.CommandQueueManager.push(queue.CommandNames.ConvertLossless, {});
    queue.CommandQueueManager.claimForExecution(convertId, "convert-owner", 60_000);

    for (const other of passes) {
        if (other === queue.CommandNames.ConvertLossless) continue;
        const decision = CommandManager.canStartCommand(other);
        assert.equal(decision.canStart, false, `${other} must wait while ConvertLossless is running`);
        assert.match(decision.reason ?? "", /Store lossless as FLAC/);
    }

    assert.equal(CommandManager.canStartCommand(queue.CommandNames.ConvertLossless, {}, null, { excludeCommandId: convertId }).canStart, true);
    assert.equal(CommandManager.canStartCommand(queue.CommandNames.Housekeeping).canStart, true, "Housekeeping must not be starved");
    assert.equal(CommandManager.canStartCommand(queue.CommandNames.RefreshArtist, { artistId: "a1" } as never, "a1").canStart, true);
    assert.equal(CommandManager.canStartCommand(queue.CommandNames.ImportDownload).canStart, true);
});

test("the weeks-long FLAC conversion makes way for lyrics, then goes on", async () => {
    const { CommandManager } = await import("./command.js");
    const { ConvertLossless, ReconcileLyrics } = queue.CommandNames;
    const convertId = queue.CommandQueueManager.push(ConvertLossless, {});
    const running = queue.CommandQueueManager.claimForExecution(convertId, "convert-owner", 60_000)!;
    assert.equal(queue.CommandQueueManager.stopRequested(convertId), false);

    const lyricsId = queue.CommandQueueManager.push(ReconcileLyrics, {});
    assert.equal(queue.CommandQueueManager.stopRequested(convertId), true);
    assert.equal(await context.persistCommandOutcome(running, new Error("Lossless storage pass cancelled")), "requeued");

    assert.equal(CommandManager.canStartCommand(ConvertLossless).canStart, false);
    assert.equal(CommandManager.canStartCommand(ReconcileLyrics).canStart, true);
    const lyrics = queue.CommandQueueManager.claimForExecution(lyricsId, "lyrics-owner", 60_000)!;
    assert.equal(queue.CommandQueueManager.stopRequested(lyricsId), false, "the conversion waiting does not stop the lyrics");
    assert.equal(await context.persistCommandOutcome(lyrics, null), "completed");
    assert.equal(CommandManager.canStartCommand(ConvertLossless).canStart, true);
});
