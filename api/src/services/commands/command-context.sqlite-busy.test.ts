import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncResource } from "node:async_hooks";
import { withSqliteWriteMutexAsync } from "../../database/sqlite-write-mutex.js";
import { after, before, beforeEach, test } from "node:test";
import { AcquisitionPlanInUseError } from "../music/acquisition-plan-ownership.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-command-busy-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.command-busy.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let queueModule: typeof import("./command-queue-manager.js");
let contextModule: typeof import("./command-context.js");

before(async () => {
    dbModule = await import("../../database.js");
    queueModule = await import("./command-queue-manager.js");
    contextModule = await import("./command-context.js");
    dbModule.initDatabase();
});

beforeEach(() => {
    dbModule.db.prepare("DELETE FROM commands").run();
});

after(() => {
    dbModule.closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

function sqliteBusy(): Error {
    const error = new Error("database is locked");
    (error as Error & { code: string }).code = "SQLITE_BUSY";
    return error;
}

test("an owned acquisition plan defers metadata work without failing or spending retry attempts", async () => {
    const { mapJob } = await import("./command-history.js");
    const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "artist", artistName: "Artist" });
    for (let turn = 0; turn < 4; turn++) {
        const worker = `plan-owner-${turn}`;
        const job = queueModule.CommandQueueManager.claimForExecution(id, worker, 60_000, new Date(Date.now() + turn * 61_000));
        assert.ok(job);
        assert.equal(await contextModule.persistCommandOutcome(job, new AcquisitionPlanInUseError(7)), "requeued");
        const row = dbModule.db.prepare("SELECT status,attempt,error,blocked_reason,retry_after,worker_id FROM commands WHERE id=?").get(id) as {
            status: string; attempt: number; error: string | null; blocked_reason: string; retry_after: string; worker_id: string | null;
        };
        assert.equal(row.status, "queued"); assert.equal(row.attempt, 0); assert.equal(row.error, null); assert.equal(row.worker_id, null);
        assert.match(row.blocked_reason, /Acquisition plan 7/);
        assert.ok(new Date(row.retry_after).getTime() > Date.now() + 50_000);
        assert.equal(queueModule.CommandQueueManager.claimForExecution(id, 'too-early', 60_000), null);
        assert.equal(mapJob(queueModule.CommandQueueManager.get(id)!).statusMessage, "Waiting for download or import to finish");
    }
    const job = queueModule.CommandQueueManager.claimForExecution(id, "ready", 60_000, new Date(Date.now() + 61_000));
    assert.ok(job);
    assert.equal(await contextModule.persistCommandOutcome(job, null), "completed");
    assert.equal(mapJob(queueModule.CommandQueueManager.get(id)!).statusMessage, undefined);
});

test("owned-plan deferral preserves the no-replay rule for file mutations", async () => {
    const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.RenameArtist, { artistName: "Bastille" } as never);
    const job = queueModule.CommandQueueManager.claimForExecution(id, "file-owner", 60_000);
    assert.ok(job);
    assert.equal(await contextModule.persistCommandOutcome(job, new AcquisitionPlanInUseError(7)), "failed");
});

test("a RefreshArtist blocked by an owned plan is deferred through the executor and not logged as failed", async () => {
    const commandHandlers = (await import("./handlers/registry.js")).commandHandlers as Record<string, unknown>;
    const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.RefreshArtist, { artistName: "Bastille" } as never);
    const job = queueModule.CommandQueueManager.claimForExecution(id, "refresh-owner", 60_000);
    assert.ok(job);
    const handler = commandHandlers[job.name];
    const consoleError = console.error;
    const errors: unknown[][] = [];
    commandHandlers[job.name] = async () => { throw new AcquisitionPlanInUseError(11); };
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
        await contextModule.executeCommand(job);
    } finally {
        commandHandlers[job.name] = handler;
        console.error = consoleError;
    }
    const row = dbModule.db.prepare("SELECT status,attempt,error,blocked_reason FROM commands WHERE id=?").get(id) as {
        status: string; attempt: number; error: string | null; blocked_reason: string | null;
    };
    assert.equal(row.status, "queued");
    assert.equal(row.attempt, 0);
    assert.equal(row.error, null);
    assert.match(row.blocked_reason ?? "", /Acquisition plan 11/);
    assert.deepEqual(errors, []);
});

test("a scheduled DownloadMissing pass waits out SQLITE_BUSY without spending attempts, then completes", async () => {
    const { mapJob } = await import("./command-history.js");
    const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.DownloadMissing, {} as never);
    // Issue #188: the old path poisoned the pass after a fixed number of busy attempts.
    for (let turn = 0; turn < 12; turn++) {
        const job = queueModule.CommandQueueManager.claimForExecution(id, `busy-${turn}`, 60_000, new Date(Date.now() + turn * 6_000));
        assert.ok(job, `turn ${turn} can claim the waiting pass`);
        assert.equal(await contextModule.persistCommandOutcome(job, sqliteBusy()), "requeued");
        const row = dbModule.db.prepare("SELECT status,attempt,error,retry_after FROM commands WHERE id=?").get(id) as {
            status: string; attempt: number; error: string | null; retry_after: string;
        };
        assert.equal(row.status, "queued");
        assert.equal(row.attempt, 0);
        assert.equal(row.error, null);
        assert.ok(new Date(row.retry_after).getTime() > Date.now() + 1_000, "the retry waits for the gate");
        assert.equal(mapJob(queueModule.CommandQueueManager.get(id)!).statusMessage, "Waiting for the database to be free");
    }
    const job = queueModule.CommandQueueManager.claimForExecution(id, "gate-free", 60_000, new Date(Date.now() + 12 * 6_000));
    assert.ok(job);
    assert.equal(await contextModule.persistCommandOutcome(job, null), "completed");
    assert.equal(queueModule.CommandQueueManager.get(id)?.status, "completed");
});

test("SQLITE_BUSY still fails rename/retag so a partial filesystem mutation is not replayed", async () => {
    const id = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.RenameArtist,
        { artistName: "Busy Rename" } as never,
        undefined,
    );
    const job = queueModule.CommandQueueManager.claimForExecution(
        id,
        "busy-test-worker",
        60_000,
    );
    assert.ok(job);

    const outcome = await contextModule.persistCommandOutcome(job, sqliteBusy());
    assert.equal(outcome, "failed");
    assert.equal(queueModule.CommandQueueManager.get(id)?.status, "failed");
});

test("completed monitoring jobs await a competing writer before queuing their terminal pass", async () => {
    const scheduler = await import("./scheduler.js");
    const commandHandlers = (await import("./handlers/registry.js")).commandHandlers as Record<string, unknown>;
    dbModule.db.prepare("DELETE FROM monitoring_runtime_state").run();
    dbModule.db.prepare("DELETE FROM runtime_controls").run();
    const id = scheduler.queueMonitoringCyclePass({ trigger: 2 });
    const job = queueModule.CommandQueueManager.claimForExecution(id, "chain-test", 60_000);
    assert.ok(job);
    const handler = commandHandlers[job.name];
    const complete = queueModule.CommandQueueManager.complete;
    const unrelatedContext = new AsyncResource("competing-chain-writer");
    let competing: Promise<void> | undefined;
    let writerEntered = false;
    let timerRan = false;
    commandHandlers[job.name] = async () => {};
    queueModule.CommandQueueManager.complete = (...args) => {
        const result = complete.apply(queueModule.CommandQueueManager, args);
        // Queue an unrelated writer immediately after outcome persistence.
        // FIFO admission grants it before the command's follow-up can write.
        competing = unrelatedContext.runInAsyncScope(() => withSqliteWriteMutexAsync(async () => {
            writerEntered = true;
            await new Promise<void>(resolve => setTimeout(() => { timerRan = true; resolve(); }, 20));
        }));
        return result;
    };
    try {
        await contextModule.executeCommand(job);
        await competing;
        assert.equal(writerEntered, true);
        assert.equal(timerRan, true);
        assert.equal(queueModule.CommandQueueManager.get(id)?.status, "completed");
        assert.equal(queueModule.CommandQueueManager.getTopPendingJobsByTypes(
            [queueModule.CommandNames.DownloadMissing], 10).length, 1);
    } finally {
        commandHandlers[job.name] = handler;
        queueModule.CommandQueueManager.complete = complete;
        await competing;
        unrelatedContext.emitDestroy();
    }
});

test("a waiting task says what it waits for, and that it keeps its progress", async () => {
    const { mapJob } = await import("./command-history.js");
    const { CommandQueueManager, CommandNames } = queueModule;
    const status = (id: number) => mapJob(CommandQueueManager.get(id)!).statusMessage;

    const rename = CommandQueueManager.push(CommandNames.RetagArtist, { artistId: "1" } as never, "1");
    assert.equal(status(rename), undefined, "nothing holds it back");
    CommandQueueManager.claimForExecution(rename, "worker", 60_000);
    CommandQueueManager.updateState(rename, { progress: 43, workerId: "worker" });
    CommandQueueManager.continueOwnedCommand(rename, "worker", {});
    assert.equal(status(rename), "Paused at 43%, continues from there");

    const cleanup = CommandQueueManager.push(CommandNames.CleanupTempFiles, {});
    CommandQueueManager.claimForExecution(cleanup, "cleaner", 60_000);
    assert.equal(status(rename), 'Paused at 43%, continues from there. Waiting: "Clean up temporary files" is running');
    const move = CommandQueueManager.push(CommandNames.MoveArtist, { artistId: "2" } as never, "2");
    assert.equal(status(move), 'Waiting: "Clean up temporary files" is running');
});
