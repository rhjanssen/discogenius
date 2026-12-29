import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-command-leases-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.command-leases.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DISCOGENIUS_SCHEDULER_THREAD_LIMIT = "1";

let dbModule: typeof import("../../database.js");
let queueModule: typeof import("./command-queue-manager.js");
let poolModule: typeof import("./worker/command-worker-pool.js");

before(async () => {
    dbModule = await import("../../database.js");
    queueModule = await import("./command-queue-manager.js");
    poolModule = await import("./worker/command-worker-pool.js");
    dbModule.initDatabase();
});

beforeEach(async () => {
    if (poolModule.CommandWorkerPool.isActive()) {
        await poolModule.CommandWorkerPool.stop();
    }
    poolModule.CommandWorkerPool.configureTestWorkerEntry(null);
    dbModule.db.prepare("DELETE FROM commands").run();
});

after(async () => {
    if (poolModule.CommandWorkerPool.isActive()) {
        await poolModule.CommandWorkerPool.stop();
    }
    poolModule.CommandWorkerPool.configureTestWorkerEntry(null);
    dbModule.closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

function queueCommand(
    behavior = "complete",
    durationMs = 25,
): number {
    return queueModule.CommandQueueManager.push(
        queueModule.CommandNames.CheckHealth,
        { testBehavior: behavior, testDurationMs: durationMs } as any,
        undefined,
    );
}

test("progress bursts stay in memory and the final outcome preserves the latest message", () => {
    const id = queueCommand();
    claim(id, "progress-owner", new Date(), 60_000);
    const changes = () => (dbModule.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    for (let progress = 0; progress < 100; progress++) {
        queueModule.CommandQueueManager.updateProgressMessage(id, {
            progress, description: `Tagged ${progress} files`, workerId: "progress-owner",
        });
    }
    assert.equal(changes(), before, "telemetry must not write once per file");
    assert.equal(queueModule.CommandQueueManager.get(id)?.progress, 99);
    assert.equal(queueModule.CommandQueueManager.get(id)?.payload.description, "Tagged 99 files");
    assert.equal(queueModule.CommandQueueManager.complete(id, "progress-owner"), true);
    const stored = dbModule.db.prepare("SELECT status, payload FROM commands WHERE id = ?").get(id) as { status: string; payload: string };
    assert.equal(stored.status, "completed");
    assert.equal(JSON.parse(stored.payload).description, "Tagged 99 files");
});

test("folder-scoped rename does not block an import or another retag", async () => {
    const { CommandManager } = await import("./command.js");
    const { DOWNLOAD_OR_IMPORT_COMMAND_NAMES } = await import("./command-names.js");
    const rename = queueNamedCommand(queueModule.CommandNames.RenameArtist, { artistId: "artist" });
    claim(rename, "rename-owner", new Date(), 60_000);
    const download = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album" });
    claim(download, "download-owner", new Date(), 60_000);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(download, "download-owner"), true);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(download, "download-owner"), false, "a reserved import cannot dispatch twice");
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.RetagArtist, {}, null, {
        excludeRunningTypes: DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
    }).canStart, true, "a folder-scoped retag keeps moving while an import runs");
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.CleanupTempFiles).canStart, false);
    queueModule.CommandQueueManager.complete(download, "download-owner");
    queueModule.CommandQueueManager.complete(rename, "rename-owner");
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.CleanupTempFiles).canStart, true);
});

test("import handoffs yield to an interactive global disk command, not to a retag", () => {
    const download = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album" });
    claim(download, "download-owner", new Date(), 60_000);
    const retag = queueNamedCommand(queueModule.CommandNames.RetagFiles, { ids: [1] });
    dbModule.db.prepare("UPDATE commands SET trigger = 1, priority = 2 WHERE id = ?").run(retag);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(download, "download-owner"), true);
    queueModule.CommandQueueManager.complete(download, "download-owner");
    const again = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album-2" });
    claim(again, "download-owner-2", new Date(), 60_000);
    const move = queueNamedCommand(queueModule.CommandNames.MoveArtist, { artistId: "artist" });
    dbModule.db.prepare("UPDATE commands SET trigger = 1, priority = 2 WHERE id = ?").run(move);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(again, "download-owner-2"), false);
    assert.notEqual(queueModule.CommandQueueManager.get(again)?.progress_phase, "importing");
    dbModule.db.prepare("UPDATE commands SET retry_after = '2999-01-01' WHERE id = ?").run(move);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(again, "download-owner-2"), true);
});

test("scheduled retags do not hold back a completed download import", () => {
    const download = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album" });
    claim(download, "download-owner", new Date(), 60_000);
    const retag = queueNamedCommand(queueModule.CommandNames.RetagFiles, { ids: [1] });
    dbModule.db.prepare("UPDATE commands SET trigger = 2, priority = 0 WHERE id = ?").run(retag);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(download, "download-owner"), true);
});

test("checkpoint continuation releases disk admission and preserves progress without spending a retry", async () => {
    const id = queueNamedCommand(queueModule.CommandNames.RetagFiles, { ids: [1, 2] });
    const first = claim(id, "unit-owner", new Date("2026-09-29T00:00:00Z"), 60_000);
    queueModule.CommandQueueManager.updateProgressMessage(id, { progress: 50, description: "Settled one file", workerId: "unit-owner" });
    const context = await import("./command-context.js");
    const { CommandContinuation } = await import("./command-continuation.js");
    assert.equal(await context.persistCommandOutcome(queueModule.CommandQueueManager.get(id)!, new CommandContinuation({ title: "durable checkpoint" })), "requeued");
    const yielded = queueModule.CommandQueueManager.get(id)!;
    assert.equal(yielded.status, "queued");
    assert.equal(yielded.progress, 50);
    assert.equal(yielded.worker_id, null);
    assert.equal(yielded.attempt, 0);
    assert.equal(yielded.payload.title, "durable checkpoint");
    assert.equal(queueModule.CommandQueueManager.continueOwnedCommand(id, "unit-owner", { title: "stale" }), false);
    const next = queueModule.CommandQueueManager.claimForExecution(id, "next-unit-owner", 60_000, new Date("2026-09-29T00:05:00Z"))!;
    assert.equal(next.started_at, first.started_at, "a work-unit boundary must not reset the command's elapsed time");
    assert.equal(next.progress, 50);
    assert.equal(next.attempt, 1);
    assert.equal(queueModule.CommandQueueManager.complete(id, "unit-owner"), false);
});

test("an aged import handoff gets the next disk slot ahead of queued manual maintenance", async () => {
    const download = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, {
        provider: "tidal", providerId: "finished-album", downloadState: { state: "importPending" },
        downloadImportHandoff: { readyAt: new Date(Date.now() - 120_000).toISOString() },
    });
    claim(download, "download-owner", new Date(), 60_000);
    // Heartbeats and telemetry must not reset the import's waiting time.
    dbModule.db.prepare("UPDATE commands SET updated_at = datetime('now') WHERE id = ?").run(download);
    const retag = queueNamedCommand(queueModule.CommandNames.RetagFiles, { ids: [1] });
    dbModule.db.prepare("UPDATE commands SET trigger = 1, priority = 2 WHERE id = ?").run(retag);
    const { CommandManager } = await import("./command.js");
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.RetagFiles, { ids: [1] }).canStart, true);
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.CleanupTempFiles).canStart, false);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(download, "download-owner"), true);
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.RetagFiles, { ids: [1] }).canStart, true, "an admitted import does not take the global disk slot");
    assert.equal(CommandManager.canStartCommand(queueModule.CommandNames.CleanupTempFiles).canStart, false, "global maintenance still waits for the import");
});

test("interactive scans blocked by running catalog work do not strand import handoffs", () => {
    const refresh = queueNamedCommand(queueModule.CommandNames.RefreshArtist, { artistId: "artist" }, "artist");
    claim(refresh, "refresh-owner", new Date(), 60_000);
    const scan = queueNamedCommand(queueModule.CommandNames.RescanFolders, { addNewArtists: true });
    dbModule.db.prepare("UPDATE commands SET trigger = 1, priority = 2 WHERE id = ?").run(scan);
    const download = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album" });
    claim(download, "download-owner", new Date(), 60_000);
    assert.equal(queueModule.CommandQueueManager.claimImportForExecution(download, "download-owner"), true);
});

test("recovery discards progress from the retired attempt before a new owner runs", () => {
    const id = queueCommand();
    claim(id, "old-owner", new Date(), 60_000);
    queueModule.CommandQueueManager.updateProgressMessage(id, {
        progress: 80, description: "Old attempt", workerId: "old-owner",
    });
    queueModule.CommandQueueManager.recoverOwnedCommand({
        id, workerId: "old-owner", reason: "worker exited", maxAttempts: 3, retryDelayMs: 0,
    });
    assert.equal(queueModule.CommandQueueManager.get(id)?.progress, 0);
    claim(id, "new-owner", new Date(), 60_000);
    queueModule.CommandQueueManager.updateProgressMessage(id, {
        progress: 90, description: "Late old attempt", workerId: "old-owner",
    });
    assert.equal(queueModule.CommandQueueManager.get(id)?.progress, 0);
    queueModule.CommandQueueManager.complete(id, "new-owner");
    assert.notEqual(queueModule.CommandQueueManager.get(id)?.payload.description, "Late old attempt");
});

function queueNamedCommand(
    name: typeof queueModule.CommandNames[keyof typeof queueModule.CommandNames],
    payload: Record<string, unknown>,
    refId?: string,
): number {
    return queueModule.CommandQueueManager.push(name as any, payload as any, refId);
}

function claim(
    id: number,
    workerId: string,
    now: Date,
    leaseMs = 100,
) {
    const job = queueModule.CommandQueueManager.claimForExecution(
        id,
        workerId,
        leaseMs,
        now,
    );
    assert.ok(job, "expected queued command to be claimed");
    return job;
}

async function waitFor(
    predicate: () => boolean,
    message: string,
    timeoutMs = 3_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(message);
}

test("healthy long-running attempt renews its lease and progress is ownership guarded", () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const id = queueCommand();
    const job = claim(id, "attempt-healthy", started, 1_000);

    assert.equal(job.attempt, 1);
    assert.equal(job.worker_id, "attempt-healthy");
    assert.equal(job.heartbeat_at, started.toISOString());
    assert.equal(job.last_progress_at, started.toISOString());

    assert.equal(
        queueModule.CommandQueueManager.renewLease(
            id,
            "attempt-healthy",
            1_000,
            new Date("2026-01-01T00:00:00.800Z"),
        ),
        true,
    );
    assert.deepEqual(
        queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.CheckHealth],
            now: new Date("2026-01-01T00:00:01.200Z"),
        }),
        [],
    );

    assert.equal(
        queueModule.CommandQueueManager.updateState(id, {
            workerId: "wrong-attempt",
            progress: 50,
            progressPhase: "must be ignored",
        }),
        null,
    );
    const updated = queueModule.CommandQueueManager.updateState(id, {
        workerId: "attempt-healthy",
        progress: 50,
        progressPhase: "validating",
        progressCurrent: 5,
        progressTotal: 10,
    });
    assert.equal(updated?.progress, 50);
    assert.equal(updated?.progress_phase, "validating");
    assert.equal(updated?.progress_current, 5);
    assert.equal(updated?.progress_total, 10);
    assert.ok(updated?.last_progress_at);
});

test("stopped heartbeat expires the lease and recovery persists reason and backoff", () => {
    const started = new Date("2099-01-01T00:00:00.000Z");
    const id = queueCommand("hang");
    claim(id, "attempt-stopped", started, 100);

    const stale = queueModule.CommandQueueManager.findStaleExecutionLeases({
        types: [queueModule.CommandNames.CheckHealth],
        now: new Date("2099-01-01T00:00:00.101Z"),
    });
    assert.equal(stale.length, 1);
    assert.equal(stale[0].reason, "lease expired");

    const recovered = queueModule.CommandQueueManager.recoverOwnedCommand({
        id,
        workerId: "attempt-stopped",
        reason: "heartbeat stopped",
        maxAttempts: 3,
        retryDelayMs: 250,
        now: new Date("2099-01-01T00:00:00.101Z"),
    });
    assert.equal(recovered.outcome, "requeued");
    assert.equal(recovered.attempt, 1);
    assert.equal(recovered.retryAfter, "2099-01-01T00:00:00.351Z");

    const row = queueModule.CommandQueueManager.get(id);
    assert.equal(row?.status, "queued");
    assert.equal(row?.worker_id, null);
    assert.equal(row?.last_retry_reason, "heartbeat stopped");
    assert.equal(row?.blocked_reason, "retry scheduled");
    assert.equal(row?.retry_after, "2099-01-01T00:00:00.351Z");
    assert.equal(
        queueModule.CommandQueueManager.getTopPendingJobsByTypes(
            [queueModule.CommandNames.CheckHealth],
        ).some((job) => job.id === id),
        false,
        "retry backoff must keep the queued command ineligible",
    );
});

test("opt-in no-progress detection respects a persisted blocked reason", () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const id = queueCommand("hang-heartbeat");
    claim(id, "attempt-no-progress", started, 60_000);

    const stale = queueModule.CommandQueueManager.findStaleExecutionLeases({
        types: [queueModule.CommandNames.CheckHealth],
        now: new Date("2026-01-01T00:00:00.101Z"),
        noProgressMs: 100,
    });
    assert.equal(stale.length, 1);
    assert.equal(stale[0].reason, "progress stopped");

    assert.ok(queueModule.CommandQueueManager.updateState(id, {
        workerId: "attempt-no-progress",
        blockedReason: "waiting on provider",
    }));
    assert.deepEqual(
        queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.CheckHealth],
            now: new Date("2026-01-01T00:00:00.200Z"),
            noProgressMs: 100,
        }),
        [],
    );
});

test("watchdog pass requeues a live-owner attempt whose configured progress expectation expired", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:00:01.001Z");
    const id = queueCommand("hang-heartbeat");
    claim(id, "attempt-watchdog", started, 60_000);
    assert.equal(
        queueModule.CommandQueueManager.renewLease(
            id,
            "attempt-watchdog",
            60_000,
            new Date("2026-01-01T00:00:01.000Z"),
        ),
        true,
    );

    const executorModule = await import("./command-executor.js");
    const result = await executorModule.recoverStaleNonDownloadCommands({
        now,
        noProgressMs: 100,
        maxAttempts: 3,
        retryBaseMs: 0,
        retryMaxMs: 0,
    });
    assert.deepEqual(result, { requeued: 1, failed: 0, stale: 1 });
    const recovered = queueModule.CommandQueueManager.get(id);
    assert.equal(recovered?.status, "queued");
    assert.match(recovered?.last_retry_reason ?? "", /^progress stopped;/);
});

test("default policy recovers a heartbeat-alive never-resolving catalog handler", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:30:00.001Z");
    const id = queueNamedCommand(
        queueModule.CommandNames.RefreshArtist,
        {
            artistId: "artist-default-policy",
            artistName: "Artist",
            workflow: "metadata-refresh",
        },
        "artist-default-policy",
    );
    claim(id, "attempt-default-policy", started, 60_000);
    // The worker is demonstrably alive immediately before the watchdog pass,
    // but its command phase has not advanced for the catalog-stage expectation.
    assert.equal(
        queueModule.CommandQueueManager.renewLease(
            id,
            "attempt-default-policy",
            5 * 60_000,
            new Date(now.getTime() - 1),
        ),
        true,
    );

    const executorModule = await import("./command-executor.js");
    const result = await executorModule.recoverStaleNonDownloadCommands({
        now,
        noProgressMs: 0,
        maxAttempts: 3,
        retryBaseMs: 0,
        retryMaxMs: 0,
    });
    assert.deepEqual(result, { requeued: 1, failed: 0, stale: 1 });
    assert.match(
        queueModule.CommandQueueManager.get(id)?.last_retry_reason ?? "",
        /^progress stopped;/,
    );

    const policyModule = await import("./command-liveness-policy.js");
    assert.equal(
        policyModule.resolveCommandNoProgressTimeoutMs(queueModule.CommandNames.RefreshArtist),
        30 * 60_000,
    );
    assert.equal(
        policyModule.resolveCommandNoProgressTimeoutMs(queueModule.CommandNames.RescanFolders),
        4 * 60 * 60_000,
    );
});

test("filesystem mutations fail closed instead of replaying without an operation journal", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:00:00.101Z");
    const id = queueNamedCommand(
        queueModule.CommandNames.MoveArtist,
        { artistId: "artist-unsafe", destinationRoot: "D:\\disposable" },
        "artist-unsafe",
    );
    claim(id, "attempt-unsafe", started, 60_000);
    assert.equal(
        queueModule.CommandQueueManager.renewLease(
            id,
            "attempt-unsafe",
            60_000,
            new Date(now.getTime() - 1),
        ),
        true,
    );

    const executorModule = await import("./command-executor.js");
    const result = await executorModule.recoverStaleNonDownloadCommands({
        now,
        noProgressMs: 100,
        maxAttempts: 3,
        retryBaseMs: 0,
        retryMaxMs: 0,
    });
    assert.deepEqual(result, { requeued: 0, failed: 1, stale: 1 });
    const failed = queueModule.CommandQueueManager.get(id);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.attempt, 1);
    assert.equal(failed?.blocked_reason, "poisoned command");
});

test("infrastructure retries are bounded and a poison command fails visibly", () => {
    const id = queueCommand("hang");
    const base = Date.parse("2026-01-01T00:00:00.000Z");

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        const now = new Date(base + attempt * 1_000);
        const workerId = `attempt-${attempt}`;
        const job = claim(id, workerId, now, 100);
        assert.equal(job.attempt, attempt);
        const recovered = queueModule.CommandQueueManager.recoverOwnedCommand({
            id,
            workerId,
            reason: `worker died on attempt ${attempt}`,
            maxAttempts: 3,
            retryDelayMs: 0,
            now: new Date(now.getTime() + 101),
        });
        assert.equal(recovered.outcome, attempt < 3 ? "requeued" : "failed");
    }

    const poisoned = queueModule.CommandQueueManager.get(id);
    assert.equal(poisoned?.status, "failed");
    assert.equal(poisoned?.attempt, 3);
    assert.equal(poisoned?.blocked_reason, "poisoned command");
    assert.match(poisoned?.error ?? "", /stopped after 3 execution attempt/);
    assert.equal(poisoned?.last_retry_reason, "worker died on attempt 3");
});

test("a recovered stale worker cannot progress, complete, fail, or recover the replacement attempt", () => {
    const id = queueCommand();
    const first = claim(id, "attempt-old", new Date("2026-01-01T00:00:00.000Z"), 100);
    assert.equal(first.attempt, 1);
    assert.equal(
        queueModule.CommandQueueManager.recoverOwnedCommand({
            id,
            workerId: "attempt-old",
            reason: "old worker stopped",
            maxAttempts: 3,
            retryDelayMs: 0,
            now: new Date("2026-01-01T00:00:00.101Z"),
        }).outcome,
        "requeued",
    );

    const replacement = claim(id, "attempt-new", new Date("2026-01-01T00:00:00.200Z"), 100);
    assert.equal(replacement.attempt, 2);
    assert.equal(queueModule.CommandQueueManager.complete(id, "attempt-old"), false);
    assert.equal(queueModule.CommandQueueManager.fail(id, "late failure", "attempt-old"), false);
    assert.equal(
        queueModule.CommandQueueManager.updateState(id, {
            workerId: "attempt-old",
            progress: 99,
            progressPhase: "late progress",
        }),
        null,
    );
    assert.equal(
        queueModule.CommandQueueManager.recoverOwnedCommand({
            id,
            workerId: "attempt-old",
            reason: "duplicate watchdog",
            maxAttempts: 3,
            retryDelayMs: 0,
        }).outcome,
        "not-owner",
    );

    const stillOwned = queueModule.CommandQueueManager.get(id);
    assert.equal(stillOwned?.status, "started");
    assert.equal(stillOwned?.worker_id, "attempt-new");
    assert.equal(stillOwned?.progress, 0);
    assert.equal(queueModule.CommandQueueManager.complete(id, "attempt-new"), true);
});

test("restart recovery records evidence and honors the poison limit", () => {
    const retryId = queueCommand();
    claim(retryId, "restart-attempt-1", new Date("2026-01-01T00:00:00.000Z"), 100);

    const poisonId = queueCommand();
    dbModule.db.prepare("UPDATE commands SET attempt = 2 WHERE id = ?").run(poisonId);
    claim(poisonId, "restart-attempt-3", new Date("2026-01-01T00:00:00.000Z"), 100);

    const recovered = queueModule.CommandQueueManager.recoverInterruptedJobsByTypes({
        types: [queueModule.CommandNames.CheckHealth],
        reason: "process restarted",
        maxAttempts: 3,
        now: new Date("2026-01-01T00:00:01.000Z"),
    });
    assert.deepEqual(recovered, { requeued: 1, failed: 1 });
    assert.equal(queueModule.CommandQueueManager.get(retryId)?.last_retry_reason, "process restarted");
    assert.equal(queueModule.CommandQueueManager.get(poisonId)?.status, "failed");
    assert.equal(queueModule.CommandQueueManager.get(poisonId)?.blocked_reason, "poisoned command");
});

test("restart recovery requeues resumable maintenance commands that made progress and poison-fails stalled ones", () => {
    const progressingId = queueModule.CommandQueueManager.push(queueModule.CommandNames.ReconcileLyrics, {});
    dbModule.db.prepare("UPDATE commands SET attempt = 2 WHERE id = ?").run(progressingId);
    claim(progressingId, "lyrics-attempt-3", new Date("2026-01-01T00:00:00.000Z"), 100);
    dbModule.db.prepare("UPDATE commands SET progress = 12, last_progress_at = ? WHERE id = ?")
        .run("2026-01-01T00:05:00.000Z", progressingId);

    const stalledId = queueModule.CommandQueueManager.push(queueModule.CommandNames.BackfillReplayGain, {});
    dbModule.db.prepare("UPDATE commands SET attempt = 2 WHERE id = ?").run(stalledId);
    claim(stalledId, "replaygain-attempt-3", new Date("2026-01-01T00:00:00.000Z"), 100);

    const recovered = queueModule.CommandQueueManager.recoverInterruptedJobsByTypes({
        types: [queueModule.CommandNames.ReconcileLyrics, queueModule.CommandNames.BackfillReplayGain],
        reason: "Discogenius process restarted while command was running",
        maxAttempts: 3,
        now: new Date("2026-01-01T00:10:00.000Z"),
    });
    assert.deepEqual(recovered, { requeued: 1, failed: 1 });
    assert.equal(queueModule.CommandQueueManager.get(progressingId)?.status, "queued");
    assert.equal(queueModule.CommandQueueManager.get(progressingId)?.attempt, 0);
    assert.equal(queueModule.CommandQueueManager.get(stalledId)?.status, "failed");
});

test("stale Artist completion events cannot chain a replacement execution", async () => {
    const eventsModule = await import("./app-events.js");
    const listenerModule = await import("../music/curation.listener.js");
    listenerModule.initCurationListeners();

    const id = queueCommand();
    claim(id, "artist-attempt-old", new Date("2026-01-01T00:00:00.000Z"), 100);
    assert.equal(
        queueModule.CommandQueueManager.recoverOwnedCommand({
            id,
            workerId: "artist-attempt-old",
            reason: "lease expired",
            maxAttempts: 3,
            retryDelayMs: 0,
            now: new Date("2026-01-01T00:00:00.101Z"),
        }).outcome,
        "requeued",
    );
    claim(id, "artist-attempt-new", new Date("2026-01-01T00:00:00.200Z"), 100);

    eventsModule.appEvents.emit(eventsModule.AppEvent.ARTIST_SCANNED, {
        commandId: id,
        workerId: "artist-attempt-old",
        artistId: "artist-1",
        artistName: "Artist",
        workflow: "monitoring-intake",
        skipCuration: false,
        skipMetadataBackfill: false,
        trigger: 2,
        priority: 0,
    });

    const chained = queueModule.CommandQueueManager.all("%", "queued", 20)
        .filter((job) => (
            job.name === queueModule.CommandNames.RescanFolders
            || job.name === queueModule.CommandNames.CurateArtist
        ));
    assert.deepEqual(chained, []);
});

test("pool abort recovers a never-resolving command and restores worker capacity", async () => {
    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./worker/command-worker-liveness.fixture${fixtureExt}`, import.meta.url);
    poolModule.CommandWorkerPool.configureTestWorkerEntry(fixtureUrl.href);
    poolModule.CommandWorkerPool.start();

    const id = queueCommand("hang-heartbeat");
    const claimed = claim(id, "attempt-hang", new Date(), 300);
    const claimedHeartbeatAt = claimed.heartbeat_at;
    const running = poolModule.CommandWorkerPool.run(claimed, {
        leaseMs: 300,
        heartbeatMs: 30,
    });

    await waitFor(
        () => poolModule.CommandWorkerPool.getSnapshot().workers.some(
            (worker) => worker.currentCommandId === id && worker.executionToken === "attempt-hang",
        ),
        "worker never accepted hanging command",
    );
    await waitFor(
        () => queueModule.CommandQueueManager.get(id)?.heartbeat_at !== claimedHeartbeatAt,
        "worker never renewed the durable command lease",
    );
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(
        queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.CheckHealth],
        }),
        [],
        "healthy heartbeats should keep a long-running command leased",
    );

    assert.equal(
        poolModule.CommandWorkerPool.abortCommand(id, "attempt-hang", "test watchdog abort"),
        true,
    );
    await assert.rejects(running, /test watchdog abort/);
    const recovery = queueModule.CommandQueueManager.recoverOwnedCommand({
        id,
        workerId: "attempt-hang",
        reason: "never-resolving handler",
        maxAttempts: 3,
        retryDelayMs: 0,
    });
    assert.equal(recovery.outcome, "requeued");

    await waitFor(
        () => {
            const snapshot = poolModule.CommandWorkerPool.getSnapshot();
            return snapshot.workers.length === 1 && snapshot.workers[0].busy === false;
        },
        "worker capacity was not restored after abort",
    );

    const replacementId = queueCommand("complete", 20);
    const replacement = claim(replacementId, "attempt-replacement", new Date(), 200);
    await poolModule.CommandWorkerPool.run(replacement, { leaseMs: 200, heartbeatMs: 20 });
    assert.equal(queueModule.CommandQueueManager.complete(replacementId, "attempt-replacement"), true);
});

test("worker death rejects the owned attempt and the pool respawns capacity", async () => {
    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./worker/command-worker-liveness.fixture${fixtureExt}`, import.meta.url);
    poolModule.CommandWorkerPool.configureTestWorkerEntry(fixtureUrl.href);
    poolModule.CommandWorkerPool.start();

    const crashId = queueCommand("crash");
    const crashed = claim(crashId, "attempt-crash", new Date(), 500);
    await assert.rejects(
        poolModule.CommandWorkerPool.run(crashed, { leaseMs: 500, heartbeatMs: 20 }),
        /exited with code 19/,
    );
    assert.equal(
        queueModule.CommandQueueManager.recoverOwnedCommand({
            id: crashId,
            workerId: "attempt-crash",
            reason: "worker exited with code 19",
            maxAttempts: 3,
            retryDelayMs: 0,
        }).outcome,
        "requeued",
    );

    await waitFor(
        () => {
            const snapshot = poolModule.CommandWorkerPool.getSnapshot();
            return snapshot.workers.length === 1 && !snapshot.workers[0].busy;
        },
        "pool did not respawn after worker death",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
        poolModule.CommandWorkerPool.getSnapshot().workers.length,
        1,
        "worker error+exit signals must produce exactly one replacement",
    );

    const healthyId = queueCommand("complete", 10);
    const healthy = claim(healthyId, "attempt-after-crash", new Date(), 200);
    await poolModule.CommandWorkerPool.run(healthy, { leaseMs: 200, heartbeatMs: 20 });
    assert.equal(queueModule.CommandQueueManager.complete(healthyId, "attempt-after-crash"), true);
});

test("planned shutdown drains a running work unit and refuses new admission", async () => {
    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./worker/command-worker-liveness.fixture${fixtureExt}`, import.meta.url);
    poolModule.CommandWorkerPool.configureTestWorkerEntry(fixtureUrl.href);
    poolModule.CommandWorkerPool.start();
    // Cold tsx/module startup can exceed the short drain deadline on Windows.
    // Complete one unit first so this checks an executing worker's drain,
    // rather than timing the loader against a production-independent 3s limit.
    const warmId = queueCommand("complete", 0);
    const warmJob = claim(warmId, "drain-warmup", new Date(), 10_000);
    await poolModule.CommandWorkerPool.run(warmJob, { leaseMs: 10_000, heartbeatMs: 50 });
    assert.equal(queueModule.CommandQueueManager.complete(warmId, "drain-warmup"), true);
    const id = queueCommand("complete", 80);
    const job = claim(id, "drain-owner", new Date(), 2_000);
    const running = poolModule.CommandWorkerPool.run(job, { leaseMs: 2_000, heartbeatMs: 50 });
    const stopping = poolModule.CommandWorkerPool.stop({ drain: true, drainTimeoutMs: 3_000 });
    await assert.rejects(poolModule.CommandWorkerPool.run(job), /shutting down/i);
    await running;
    await stopping;
    assert.equal(poolModule.CommandWorkerPool.isActive(), false);
    assert.equal(poolModule.CommandWorkerPool.getSnapshot().workers.length, 0);
});

test("an unexpected clean worker exit is recovered and capacity is restored", async () => {
    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./worker/command-worker-liveness.fixture${fixtureExt}`, import.meta.url);
    poolModule.CommandWorkerPool.configureTestWorkerEntry(fixtureUrl.href);
    poolModule.CommandWorkerPool.start();

    const exitId = queueCommand("exit-zero");
    const exited = claim(exitId, "attempt-exit-zero", new Date(), 500);
    await assert.rejects(
        poolModule.CommandWorkerPool.run(exited, { leaseMs: 500, heartbeatMs: 20 }),
        /exited unexpectedly with code 0/,
    );
    assert.equal(
        queueModule.CommandQueueManager.recoverOwnedCommand({
            id: exitId,
            workerId: "attempt-exit-zero",
            reason: "worker exited unexpectedly with code 0",
            maxAttempts: 3,
            retryDelayMs: 0,
        }).outcome,
        "requeued",
    );
    await waitFor(
        () => {
            const snapshot = poolModule.CommandWorkerPool.getSnapshot();
            return snapshot.workers.length === 1 && !snapshot.workers[0].busy;
        },
        "pool did not recover an unexpected clean exit",
    );
});

test("active progress updates automatically extend lease and prevent watchdog recovery within noProgressMs", () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const id = queueCommand("hang");
    claim(id, "attempt-progressing", started, 1_000);

    // Initial state: lease expires at started + 1000ms
    const initialJob = queueModule.CommandQueueManager.get(id);
    const initialExpiry = initialJob?.lease_expires_at;
    assert.ok(initialExpiry);

    // Advance progress at 500ms
    queueModule.CommandQueueManager.updateState(id, {
        workerId: "attempt-progressing",
        progress: 25,
        progressPhase: "processing chunk 1",
    });

    const updatedJob = queueModule.CommandQueueManager.get(id);
    assert.ok(updatedJob?.lease_expires_at);
    // Lease must have been extended
    assert.ok(
        new Date(updatedJob!.lease_expires_at!).getTime() >= new Date(initialExpiry!).getTime(),
        "lease_expires_at should be extended on progress update",
    );

    // Even if lease expired past now, active progress within noProgressMs protects the worker
    const simulatedNow = new Date("2026-01-01T00:01:00.000Z");
    const stale = queueModule.CommandQueueManager.findStaleExecutionLeases({
        types: [queueModule.CommandNames.CheckHealth],
        now: simulatedNow,
        noProgressMs: 300_000, // 5 minutes progress timeout
    });

    assert.equal(
        stale.length,
        0,
        "worker actively making progress within noProgressMs must not be killed as lease expired",
    );
});

test("command history sorts earlier ISO-formatted failures below later space-delimited completions", () => {
    // Insert an earlier failed command with ISO timestamp (00:47:25)
    dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, started_at, completed_at)
        VALUES ('CheckHealth', '{}', 1, 'failed', '2026-09-03T00:47:25.821Z', '2026-09-03T00:47:25.821Z', '2026-09-03T00:47:25.821Z')
    `).run();

    // Insert a later completed command with SQLite standard space-delimited timestamp (12:06:43)
    dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, started_at, completed_at)
        VALUES ('CheckHealth', '{}', 1, 'completed', '2026-09-03 12:06:00', '2026-09-03 12:06:10', '2026-09-03 12:06:43')
    `).run();

    const history = queueModule.CommandQueueManager.getHistory(10, 0);
    assert.ok(history.length >= 2);
    // The later completed command (12:06) must sort FIRST, before the midnight failure (00:47)
    assert.equal(history[0].status, "completed");
    assert.equal(history[1].status, "failed");
});

test("executor startup waits for a writer before recovering interrupted commands", async (t) => {
    const { CommandExecutor } = await import("./command-executor.js");
    const loop = t.mock.method(CommandExecutor as any, "loop", async () => {});
    const id = queueCommand();
    claim(id, "previous-process", new Date(), 60_000);
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const blocker = dbModule.withSqliteWriteGateAsyncForTests(() => {
        acquired();
        return new Promise<void>(resolve => { release = resolve; });
    }, "test:startup-writer");
    await ready;
    let settled = false;
    const startup = Promise.resolve().then(() => CommandExecutor.start());
    void startup.then(() => { settled = true; }, () => { settled = true; });
    try {
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(settled, false, "startup must wait without failing while another writer holds the gate");
        assert.equal(loop.mock.callCount(), 0);
    } finally {
        release();
        await blocker;
        try { await startup; } finally { CommandExecutor.stop(); }
    }
    assert.equal(queueModule.CommandQueueManager.get(id)?.status, "queued");
    assert.equal(loop.mock.callCount(), 1, "recovery must be followed by queue execution");
});

test("executor still starts after startup recovery fails", async (t) => {
    const { CommandExecutor } = await import("./command-executor.js");
    const loop = t.mock.method(CommandExecutor as any, "loop", async () => {});
    t.mock.method(queueModule.CommandQueueManager, "recoverInterruptedJobsByTypes", () => {
        throw new Error("injected recovery failure");
    });
    try {
        await CommandExecutor.start();
        assert.equal(loop.mock.callCount(), 1, "workers must start even when restart recovery throws");
    } finally {
        CommandExecutor.stop();
    }
});

test("watchdog keeps RefreshArtist alive when per-batch progress advances last_progress_at", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const id = queueNamedCommand(
        queueModule.CommandNames.RefreshArtist,
        {
            artistName: "Artist",
            providerId: "artist-batch-progress",
        },
        "artist-batch-progress",
    );
    claim(id, "attempt-refresh-progress", started, 60_000);

    // Command started at 00:00:00. At 00:25:00, batch metadata hydration updates progress,
    // advancing last_progress_at to 00:25:00 while renewing the lease.
    dbModule.db.prepare(`
        UPDATE commands
        SET lease_expires_at = '2026-01-01 01:00:00.000',
            last_progress_at = '2026-01-01 00:25:00.000'
        WHERE id = ?
    `).run(id);

    // At 00:35:00 (> 30 min after command start, but only 10 min since the last batch progress):
    const nowDuringWork = new Date("2026-01-01T00:35:00.000Z");
    const executorModule = await import("./command-executor.js");
    const duringWork = await executorModule.recoverStaleNonDownloadCommands({
        now: nowDuringWork,
        noProgressMs: 0,
        maxAttempts: 3,
        retryBaseMs: 0,
        retryMaxMs: 0,
    });
    assert.deepEqual(duringWork, { requeued: 0, failed: 0, stale: 0 });
    assert.equal(queueModule.CommandQueueManager.get(id)?.status, "started");

    // At 00:56:00 (> 30 min after the last batch progress update at 00:25:00):
    const nowAfterHalt = new Date("2026-01-01T00:56:00.000Z");
    const afterHalt = await executorModule.recoverStaleNonDownloadCommands({
        now: nowAfterHalt,
        noProgressMs: 0,
        maxAttempts: 3,
        retryBaseMs: 0,
        retryMaxMs: 0,
    });
    assert.deepEqual(afterHalt, { requeued: 1, failed: 0, stale: 1 });
    assert.match(
        queueModule.CommandQueueManager.get(id)?.last_retry_reason ?? "",
        /^progress stopped;/,
    );
});

test("TIDAL download is recovered while Apple Music is in rate-limit backoff", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:30:00.001Z");
    const retryUntil = new Date("2026-01-01T00:35:00.000Z");

    const tidalId = queueNamedCommand(
        queueModule.CommandNames.DownloadAlbum,
        { provider: "tidal", providerId: "album-tidal" },
        "album-tidal",
    );
    claim(tidalId, "attempt-tidal", started, 60_000);
    dbModule.db.prepare(`
        UPDATE commands
        SET lease_expires_at = '2026-01-01 00:01:00.000',
            last_progress_at = '2026-01-01 00:00:00.000'
        WHERE id = ?
    `).run(tidalId);

    const appleId = queueNamedCommand(
        queueModule.CommandNames.DownloadAlbum,
        { provider: "apple-music", providerId: "album-apple" },
        "album-apple",
    );
    claim(appleId, "attempt-apple", started, 60_000);
    dbModule.db.prepare(`
        UPDATE commands
        SET lease_expires_at = '2026-01-01 00:01:00.000',
            last_progress_at = '2026-01-01 00:00:00.000'
        WHERE id = ?
    `).run(appleId);

    const { providerRequestState } = await import("../providers/provider-request-state.js");
    const requestState = providerRequestState();
    requestState.defer("apple-music", retryUntil.getTime());

    try {
        const stale = queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.DownloadAlbum],
            now,
            noProgressMs: 0,
        });
        const staleIds = stale.map((entry) => entry.id);
        assert.ok(staleIds.includes(tidalId), "TIDAL download must be recovered even when Apple Music is in backoff");
        assert.ok(!staleIds.includes(appleId), "Apple Music download must be shielded during Apple Music backoff");
    } finally {
        requestState.resetForTests();
    }
});

test("watchdog does not recover non-download commands while SQLite write gate is contended", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:30:00.001Z");
    const id = queueNamedCommand(
        queueModule.CommandNames.RefreshArtist,
        {
            artistId: "artist-write-gate-contended",
            artistName: "Artist",
            workflow: "metadata-refresh",
        },
        "artist-write-gate-contended",
    );
    claim(id, "attempt-write-gate", started, 1_000);
    dbModule.db.prepare(`
        UPDATE commands
        SET lease_expires_at = '2026-01-01 00:01:00.000',
            last_progress_at = '2026-01-01 00:00:00.000'
        WHERE id = ?
    `).run(id);

    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const blocker = dbModule.withSqliteWriteGateAsyncForTests(() => {
        acquired();
        return new Promise<void>((resolve) => { release = resolve; });
    }, "servarr:relationship-credits");
    await ready;

    const executorModule = await import("./command-executor.js");
    try {
        let timer: NodeJS.Timeout | undefined;
        const result = await Promise.race([
            executorModule.recoverStaleNonDownloadCommands({
                now,
                noProgressMs: 0,
                maxAttempts: 3,
                retryBaseMs: 0,
                retryMaxMs: 0,
            }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("watchdog recovery blocked on held write gate instead of returning")), 1000);
            }),
        ]).finally(() => clearTimeout(timer));
        assert.deepEqual(result, { requeued: 0, failed: 0, stale: 0 });
        assert.equal(queueModule.CommandQueueManager.get(id)?.status, "started");
    } finally {
        release();
        await blocker;
    }
});

test("watchdog recovers commands once SQLite write gate hold exceeds shield cap", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    const id = queueNamedCommand(
        queueModule.CommandNames.RefreshArtist,
        {
            artistId: "artist-write-gate-cap",
            artistName: "Artist",
            workflow: "metadata-refresh",
        },
        "artist-write-gate-cap",
    );
    claim(id, "attempt-write-gate-cap", started, 1_000);
    dbModule.db.prepare(`
        UPDATE commands
        SET lease_expires_at = '2026-01-01 00:01:00.000',
            last_progress_at = '2026-01-01 00:00:00.000'
        WHERE id = ?
    `).run(id);

    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => { acquired = resolve; });
    const blocker = dbModule.withSqliteWriteGateAsyncForTests(() => {
        acquired();
        return new Promise<void>((resolve) => { release = resolve; });
    }, "servarr:relationship-credits");
    await ready;

    try {
        const diagnostics = (await import("../../database/sqlite-write-mutex.js")).sqliteWriteMutexDiagnostics();
        assert.equal(diagnostics.held, true);

        // When the hold is young, write gate shields recovery
        const youngNow = new Date();
        const youngStale = queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.RefreshArtist],
            now: youngNow,
            noProgressMs: 0,
        });
        assert.deepEqual(youngStale, [], "young write gate hold must shield stale lease recovery");

        // When the hold exceeds the shield cap (DEFAULT_WRITE_GATE_SHIELD_CAP_MS), shield expires
        const { DEFAULT_WRITE_GATE_SHIELD_CAP_MS } = await import("../../database/sqlite-write-mutex.js");
        const oldNow = new Date(Date.now() + DEFAULT_WRITE_GATE_SHIELD_CAP_MS + 5_000);
        const oldStale = queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.RefreshArtist],
            now: oldNow,
            noProgressMs: 0,
        });
        assert.equal(oldStale.length, 1, "stale lease must be reported once write gate hold exceeds shield cap");
        assert.equal(oldStale[0].id, id);
    } finally {
        release();
        await blocker;
    }
});

test("command whose DB lease expired is protected while worker IPC heartbeat is recent, but expires once heartbeat goes stale", async () => {
    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./worker/command-worker-liveness.fixture${fixtureExt}`, import.meta.url);
    poolModule.CommandWorkerPool.configureTestWorkerEntry(fixtureUrl.href);
    poolModule.CommandWorkerPool.start();

    const id = queueCommand("hang-ipc-heartbeat-no-db");
    const claimed = claim(id, "attempt-ipc-heartbeat", new Date(), 100);
    const running = poolModule.CommandWorkerPool.run(claimed, {
        leaseMs: 100,
        heartbeatMs: 25,
    });

    try {
        await waitFor(
            () => poolModule.CommandWorkerPool.hasLiveWorkerHeartbeat(id),
            "worker never established live IPC heartbeat",
        );

        // Wait past the DB lease expiry (100ms)
        await new Promise((resolve) => setTimeout(resolve, 150));

        const commandRow = queueModule.CommandQueueManager.get(id);
        assert.ok(commandRow?.lease_expires_at, "command must have lease_expires_at");
        assert.ok(
            Date.parse(commandRow.lease_expires_at) <= Date.now(),
            "DB lease must be expired",
        );

        // At current time, recent IPC heartbeat protects the command from being marked stale
        const activeLeases = queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.CheckHealth],
            now: new Date(),
        });
        assert.deepEqual(
            activeLeases.filter((entry) => entry.id === id),
            [],
            "command with live IPC heartbeat must not be marked stale even if DB lease expired",
        );

        // Advance simulated time past the 60s IPC heartbeat window
        const staleTime = new Date(Date.now() + 70_000);
        const staleLeases = queueModule.CommandQueueManager.findStaleExecutionLeases({
            types: [queueModule.CommandNames.CheckHealth],
            now: staleTime,
        });
        const matched = staleLeases.filter((entry) => entry.id === id);
        assert.equal(matched.length, 1, "command must be marked stale once IPC heartbeat is older than 60s");
        assert.equal(matched[0].reason, "lease expired");
    } finally {
        poolModule.CommandWorkerPool.abortCommand(id, "attempt-ipc-heartbeat", "test abort");
        await running.catch(() => {});
    }
});

test("computeAvailableCommandSlots reserves 1 worker for pending import handoffs without deadlocking", async () => {
    const { computeAvailableCommandSlots } = await import("./command-executor.js");

    // 3-worker pool with 1 idle worker and a pending import handoff (no active import): reserve the last worker.
    assert.equal(
        computeAvailableCommandSlots({
            paused: false,
            executorSlots: 1,
            poolActive: true,
            poolTotalWorkers: 3,
            poolIdleWorkers: 1,
            hasPendingImportHandoff: true,
            importExecutionActive: false,
        }),
        0,
    );

    // 3-worker pool with all 3 idle and a pending import handoff: allow at most 2 non-download commands.
    assert.equal(
        computeAvailableCommandSlots({
            paused: false,
            executorSlots: 3,
            poolActive: true,
            poolTotalWorkers: 3,
            poolIdleWorkers: 3,
            hasPendingImportHandoff: true,
            importExecutionActive: false,
        }),
        2,
    );

    // Pool of size 1: never reserve 1 (would deadlock all non-download commands).
    assert.equal(
        computeAvailableCommandSlots({
            paused: false,
            executorSlots: 1,
            poolActive: true,
            poolTotalWorkers: 1,
            poolIdleWorkers: 1,
            hasPendingImportHandoff: true,
            importExecutionActive: false,
        }),
        1,
    );

    // Import already executing: do not reserve an extra worker.
    assert.equal(
        computeAvailableCommandSlots({
            paused: false,
            executorSlots: 2,
            poolActive: true,
            poolTotalWorkers: 3,
            poolIdleWorkers: 2,
            hasPendingImportHandoff: true,
            importExecutionActive: true,
        }),
        2,
    );

    // No pending import handoff (or expired lease): full idle capacity available.
    assert.equal(
        computeAvailableCommandSlots({
            paused: false,
            executorSlots: 3,
            poolActive: true,
            poolTotalWorkers: 3,
            poolIdleWorkers: 1,
            hasPendingImportHandoff: false,
            importExecutionActive: false,
        }),
        1,
    );

    // Paused background work returns 0; inactive pool returns executorSlots.
    assert.equal(
        computeAvailableCommandSlots({
            paused: true,
            executorSlots: 3,
            poolActive: true,
            poolTotalWorkers: 3,
            poolIdleWorkers: 3,
            hasPendingImportHandoff: false,
            importExecutionActive: false,
        }),
        0,
    );
    assert.equal(
        computeAvailableCommandSlots({
            paused: false,
            executorSlots: 2,
            poolActive: false,
            poolTotalWorkers: 0,
            poolIdleWorkers: 0,
            hasPendingImportHandoff: true,
            importExecutionActive: false,
        }),
        2,
    );
});

test("CommandExecutor loop leaves 1 worker free for a live importPending handoff when RefreshArtist is queued", async (t) => {
    const { CommandExecutor } = await import("./command-executor.js");
    const executorAny = CommandExecutor as any;

    const runSingleLoopPass = async (workers: Array<{ busy: boolean }>): Promise<number[]> => {
        const startedIds: number[] = [];
        const isActiveMock = t.mock.method(poolModule.CommandWorkerPool, "isActive", () => true);
        const snapshotMock = t.mock.method(poolModule.CommandWorkerPool, "getSnapshot", () => ({
            workers: workers.map((w, idx) => ({ workerIndex: idx, busy: w.busy })),
            queued: 0,
        }) as any);
        const recoverMock = t.mock.method(executorAny, "maybeRecoverStaleJobs", async () => {});
        const startJobMock = t.mock.method(executorAny, "startJob", async (job: { id: number }) => {
            startedIds.push(job.id);
        });
        const sleepMock = t.mock.method(executorAny, "sleep", async () => {
            executorAny.isRunning = false;
        });

        try {
            executorAny.isRunning = true;
            await executorAny.loop();
            return startedIds;
        } finally {
            executorAny.isRunning = false;
            isActiveMock.mock.restore();
            snapshotMock.mock.restore();
            recoverMock.mock.restore();
            startJobMock.mock.restore();
            sleepMock.mock.restore();
        }
    };

    const seedDownloadHandoff = (suffix: string, options: { lease: "live" | "expired"; state: "importPending" | "importing" }) => {
        const id = queueNamedCommand(queueModule.CommandNames.DownloadAlbum, {
            provider: "tidal",
            providerId: `handoff-${suffix}`,
            downloadState: { state: options.state, progress: 100 },
            downloadImportHandoff: {
                readyAt: new Date().toISOString(),
                importPayload: { target: suffix },
                ...(options.state === "importing" ? { executionStartedAt: new Date().toISOString() } : {}),
            },
        }, `handoff-${suffix}`);
        const leaseMs = options.lease === "live" ? 60_000 : -60_000;
        const leaseExpiry = new Date(Date.now() + leaseMs).toISOString();
        dbModule.db.prepare(`
            UPDATE commands
            SET status = 'started', worker_id = ?, lease_expires_at = ?, progress_phase = ?
            WHERE id = ?
        `).run(`download-worker-${suffix}`, leaseExpiry, options.state === "importing" ? "importing" : "waiting to import", id);
        return id;
    };

    const refreshId = queueNamedCommand(
        queueModule.CommandNames.RefreshArtist,
        { artistId: "artist-reserve", artistName: "Reserve Artist" },
        "artist-reserve",
    );

    // 1. Live importPending handoff + 3 workers (2 busy, 1 idle): RefreshArtist must leave the last worker free.
    const liveHandoffId = seedDownloadHandoff("live", { lease: "live", state: "importPending" });
    assert.deepEqual(
        await runSingleLoopPass([{ busy: true }, { busy: true }, { busy: false }]),
        [],
        "queued RefreshArtist must not take the last idle worker while an importPending handoff is waiting",
    );

    // 2. Same live handoff, but poolSize === 1 (1 idle): must NOT deadlock.
    assert.deepEqual(
        await runSingleLoopPass([{ busy: false }]),
        [refreshId],
        "single-worker pool must not deadlock on pending import reservation",
    );

    // 3. Another import is already executing (live lease): RefreshArtist may take the idle worker.
    const activeImportId = seedDownloadHandoff("active-import", { lease: "live", state: "importing" });
    assert.deepEqual(
        await runSingleLoopPass([{ busy: true }, { busy: true }, { busy: false }]),
        [refreshId],
        "queued RefreshArtist may proceed when an import is already actively executing",
    );
    dbModule.db.prepare("DELETE FROM commands WHERE id = ?").run(activeImportId);

    // 4. Handoff lease expired: RefreshArtist must NOT stay blocked.
    dbModule.db.prepare("UPDATE commands SET lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 60_000).toISOString(), liveHandoffId);
    assert.deepEqual(
        await runSingleLoopPass([{ busy: true }, { busy: true }, { busy: false }]),
        [refreshId],
        "expired importPending lease must not reserve a worker slot",
    );
});

test("slow-DB pressure defers a 2nd concurrent RefreshArtist while split-tier (fast DB + slow media) allows it and pins file pass to 1", async () => {
    const { CommandManager } = await import("./command.js");
    const { shouldDeferConcurrentRefreshArtist } = await import("./command-executor.js");
    const { updateConfig } = await import("../config/config.js");
    const {
        resetSqliteWriteGateContentionForTests,
        sqliteWritePressure,
        withSqliteWriteMutexSync,
    } = await import("../../database/sqlite-write-mutex.js");
    const {
        resetMediaIoTelemetryForTests,
        withAlbumFolder,
        withHddIoPermit,
    } = await import("./disk-admission.js");
    const { runAdaptivePool } = await import("../mediafiles/file-pass-pool.js");

    const prevSource = (await import("../config/config.js")).getConfigSection("catalog").source;
    const prevEnv = process.env.DISCOGENIUS_LOCAL_MB_REFRESH_CONCURRENCY;
    const actualNow = Date.now;
    delete process.env.DISCOGENIUS_LOCAL_MB_REFRESH_CONCURRENCY;
    updateConfig("catalog", { source: "musicbrainz" });
    resetSqliteWriteGateContentionForTests();
    resetMediaIoTelemetryForTests();

    try {
        // Pure helper assertions.
        assert.equal(shouldDeferConcurrentRefreshArtist({
            candidateName: queueModule.CommandNames.RefreshArtist,
            activeRefreshArtistCount: 0,
            dbWritePressure: true,
        }), false, "first RefreshArtist must still run under DB pressure");
        assert.equal(shouldDeferConcurrentRefreshArtist({
            candidateName: queueModule.CommandNames.RefreshArtist,
            activeRefreshArtistCount: 1,
            dbWritePressure: true,
        }), true, "2nd RefreshArtist must defer when SQLite write pressure is true");
        assert.equal(shouldDeferConcurrentRefreshArtist({
            candidateName: queueModule.CommandNames.RefreshArtist,
            activeRefreshArtistCount: 1,
            dbWritePressure: false,
        }), false, "2nd RefreshArtist is allowed when DB is healthy");

        // Start 1 RefreshArtist in DB.
        const firstId = queueNamedCommand(
            queueModule.CommandNames.RefreshArtist,
            { artistId: "artist-1", artistName: "Artist 1" },
            "artist-1",
        );
        claim(firstId, "refresh-owner-1", new Date(), 60_000);

        // Split-tier scenario: fast DB (!sqliteWritePressure()) + slow media (> 1000ms permit hold).
        let now = Date.now();
        Date.now = () => now;
        await withAlbumFolder("/library/split-tier-slow-hdd", { role: "other", commandId: 99 }, () =>
            withHddIoPermit({ role: "other", commandId: 99 }, async () => {
                now += 1_200;
            }),
        );
        Date.now = actualNow;

        assert.equal(sqliteWritePressure(), false, "slow media must not create DB write pressure");
        assert.equal(
            CommandManager.canStartCommand(
                queueModule.CommandNames.RefreshArtist,
                { artistId: "artist-2" },
                "artist-2",
            ).canStart,
            true,
            "split-tier fast DB + slow media must still allow a 2nd concurrent RefreshArtist",
        );

        let peakWorkers = 0;
        let runningWorkers = 0;
        await runAdaptivePool(
            [1, 2, 3, 4, 5, 6],
            { maxConcurrency: 4 },
            async () => {
                runningWorkers += 1;
                peakWorkers = Math.max(peakWorkers, runningWorkers);
                await new Promise((resolve) => setTimeout(resolve, 5));
                runningWorkers -= 1;
            },
        );
        assert.equal(peakWorkers, 1, "split-tier slow media must hold adaptive file pass at 1 worker");

        // Slow-DB scenario: simulate a >= 250ms SQLite write hold ending right now -> sqliteWritePressure() becomes true.
        now = actualNow() - 300;
        Date.now = () => now;
        withSqliteWriteMutexSync(() => {
            now += 300;
        }, "test:slow-db-refresh");
        Date.now = actualNow;

        assert.equal(sqliteWritePressure(), true, "300ms SQLite hold must set sqliteWritePressure()");
        const secondDecision = CommandManager.canStartCommand(
            queueModule.CommandNames.RefreshArtist,
            { artistId: "artist-2" },
            "artist-2",
        );
        assert.equal(
            secondDecision.canStart,
            false,
            "slow DB (sqliteWritePressure() === true) must defer a 2nd concurrent RefreshArtist",
        );

        // With 0 active RefreshArtist runs, even a slow DB still lets the 1st RefreshArtist start.
        dbModule.db.prepare("DELETE FROM commands WHERE id = ?").run(firstId);
        now = actualNow() - 300;
        Date.now = () => now;
        withSqliteWriteMutexSync(() => {
            now += 300;
        }, "test:slow-db-refresh-first-allowed");
        Date.now = actualNow;
        assert.equal(sqliteWritePressure(), true, "pressure must remain active after deleting prior command");
        assert.equal(
            CommandManager.canStartCommand(
                queueModule.CommandNames.RefreshArtist,
                { artistId: "artist-2" },
                "artist-2",
            ).canStart,
            true,
            "slow DB must still allow the 1st RefreshArtist to run",
        );

        // Verify CommandExecutor.loop() itself defers the 2nd queued RefreshArtist when sqliteWritePressure() is true.
        const { CommandExecutor } = await import("./command-executor.js");
        const executorAny = CommandExecutor as any;
        const firstQueued = queueNamedCommand(
            queueModule.CommandNames.RefreshArtist,
            { artistId: "artist-loop-1", artistName: "Loop 1" },
            "artist-loop-1",
        );
        const secondQueued = queueNamedCommand(
            queueModule.CommandNames.RefreshArtist,
            { artistId: "artist-loop-2", artistName: "Loop 2" },
            "artist-loop-2",
        );
        now = actualNow() - 300;
        Date.now = () => now;
        withSqliteWriteMutexSync(() => {
            now += 300;
        }, "test:slow-db-executor-loop");
        Date.now = actualNow;
        assert.equal(sqliteWritePressure(), true);

        const startedInLoop: number[] = [];
        const origIsActive = poolModule.CommandWorkerPool.isActive;
        const origGetSnapshot = poolModule.CommandWorkerPool.getSnapshot;
        const origRecover = executorAny.maybeRecoverStaleJobs;
        const origStartJob = executorAny.startJob;
        const origSleep = executorAny.sleep;
        try {
            poolModule.CommandWorkerPool.isActive = () => true;
            poolModule.CommandWorkerPool.getSnapshot = () => ({
                workers: [{ workerIndex: 0, busy: false }, { workerIndex: 1, busy: false }],
                queued: 0,
            }) as any;
            executorAny.maybeRecoverStaleJobs = async () => {};
            executorAny.startJob = async (job: { id: number }) => { startedInLoop.push(job.id); };
            executorAny.sleep = async () => { executorAny.isRunning = false; };
            executorAny.isRunning = true;
            await executorAny.loop();
        } finally {
            executorAny.isRunning = false;
            poolModule.CommandWorkerPool.isActive = origIsActive;
            poolModule.CommandWorkerPool.getSnapshot = origGetSnapshot;
            executorAny.maybeRecoverStaleJobs = origRecover;
            executorAny.startJob = origStartJob;
            executorAny.sleep = origSleep;
        }
        assert.deepEqual(
            startedInLoop,
            [firstQueued],
            `CommandExecutor.loop() must start only the 1st RefreshArtist under DB pressure (not ${secondQueued})`,
        );
    } finally {
        Date.now = actualNow;
        resetSqliteWriteGateContentionForTests();
        resetMediaIoTelemetryForTests();
        if (prevEnv === undefined) delete process.env.DISCOGENIUS_LOCAL_MB_REFRESH_CONCURRENCY;
        else process.env.DISCOGENIUS_LOCAL_MB_REFRESH_CONCURRENCY = prevEnv;
        updateConfig("catalog", { source: prevSource });
    }
});

test("enqueueOrCoalesceRetagFiles merges ids-only queued rows, enforces cap, skips started and scoped rows", () => {
    const queue = queueModule.CommandQueueManager;
    assert.equal(queue.enqueueOrCoalesceRetagFiles([]), -1);
    assert.equal(queue.enqueueOrCoalesceRetagFiles([0, -5, Number.NaN]), -1);

    const first = queue.enqueueOrCoalesceRetagFiles([10, 20, 10], "retag-files:moved:10,20");
    assert.ok(first > 0);
    const second = queue.enqueueOrCoalesceRetagFiles([20, 30, 40], "retag-files:moved:20,30,40");
    assert.equal(second, first);
    const third = queue.enqueueOrCoalesceRetagFiles([40, 50], "import-tag-repair:99");
    assert.equal(third, first);

    const queuedRows = dbModule.db.prepare("SELECT id, payload FROM commands WHERE name = 'RetagFiles' AND status = 'queued'").all() as Array<{ id: number; payload: string }>;
    assert.equal(queuedRows.length, 1);
    assert.deepEqual(JSON.parse(queuedRows[0].payload).ids, [10, 20, 30, 40, 50]);

    // A non-ids scoped RetagFiles row must never be merged into.
    dbModule.db.prepare("DELETE FROM commands").run();
    const scopedArtist = queue.push(queueModule.CommandNames.RetagFiles, { ids: [1], artistId: "artist-1" }, "scope:artist");
    const scopedAlbum = queue.push(queueModule.CommandNames.RetagFiles, { albumId: "album-1", applyAll: true }, "scope:album");
    const scopedStrip = queue.push(queueModule.CommandNames.RetagFiles, { ids: [2], stripOnly: true }, "scope:strip");
    const scopedLibrary = queue.push(queueModule.CommandNames.RetagFiles, { ids: [3], library: true }, "scope:library");
    const scopedDescribed = queue.push(queueModule.CommandNames.RetagFiles, { ids: [4], description: "Manual retag" }, "scope:manual");
    const fresh = queue.enqueueOrCoalesceRetagFiles([99], "retag-files:moved:99");
    assert.ok(![scopedArtist, scopedAlbum, scopedStrip, scopedLibrary, scopedDescribed].includes(fresh));
    assert.deepEqual(queue.get(scopedArtist)?.payload.ids, [1]);
    assert.equal(queue.get(scopedAlbum)?.payload.ids, undefined);
    assert.deepEqual(queue.get(scopedStrip)?.payload.ids, [2]);
    assert.deepEqual(queue.get(scopedLibrary)?.payload.ids, [3]);
    assert.deepEqual(queue.get(scopedDescribed)?.payload.ids, [4]);
    assert.deepEqual(queue.get(fresh)?.payload.ids, [99]);

    // A started RetagFiles row must never be mutated.
    dbModule.db.prepare("DELETE FROM commands").run();
    const running = queue.enqueueOrCoalesceRetagFiles([101, 102], "retag-files:moved:101,102");
    claim(running, "retag-worker", new Date(), 60_000);
    // Same dedupKey while started does not duplicate into a new queued batch.
    assert.equal(queue.enqueueOrCoalesceRetagFiles([101, 102], "retag-files:moved:101,102"), running);
    // New batch creates a separate queued row; started row stays untouched.
    const nextBatch = queue.enqueueOrCoalesceRetagFiles([103, 104], "retag-files:moved:103,104");
    assert.notEqual(nextBatch, running);
    assert.deepEqual(queue.get(running)?.payload.ids, [101, 102]);
    assert.deepEqual(queue.get(nextBatch)?.payload.ids, [103, 104]);

    // Cap overflow (2000 unique IDs) starts a second queued row cleanly.
    dbModule.db.prepare("DELETE FROM commands").run();
    const capIds = Array.from({ length: 1995 }, (_, index) => index + 1);
    const batchA = queue.enqueueOrCoalesceRetagFiles(capIds, "retag-files:batch-a");
    const overflowIds = Array.from({ length: 10 }, (_, index) => 2000 + index);
    const batchB = queue.enqueueOrCoalesceRetagFiles(overflowIds, "retag-files:batch-b");
    assert.notEqual(batchB, batchA);
    assert.equal(queue.get(batchA)?.payload.ids?.length, 1995);
    assert.deepEqual(queue.get(batchB)?.payload.ids, overflowIds);
    // Subsequent small batch coalesces into batchB (the row with room).
    const batchC = queue.enqueueOrCoalesceRetagFiles([3001], "retag-files:batch-c");
    assert.equal(batchC, batchB);
    assert.equal(queue.get(batchB)?.payload.ids?.length, 11);
});

test("coalesceQueuedRetagFiles collapses fragmented queued ids-only rows into bounded survivors and is idempotent", async (t) => {
    const queue = queueModule.CommandQueueManager;
    const { appEvents, AppEvent } = await import("./app-events.js");

    // 5 fragmented queued ids-only rows with duplicates (unique IDs: 1..10).
    const frag1 = queue.push(queueModule.CommandNames.RetagFiles, { ids: [1, 2, 2] }, "legacy:1");
    const frag2 = queue.push(queueModule.CommandNames.RetagFiles, { ids: [2, 3, 4] }, "legacy:2");
    const frag3 = queue.push(queueModule.CommandNames.RetagFiles, { ids: [4, 5, 6] }, "legacy:3");
    const frag4 = queue.push(queueModule.CommandNames.RetagFiles, { ids: [7, 8] }, "legacy:4");
    const frag5 = queue.push(queueModule.CommandNames.RetagFiles, { ids: [8, 9, 10] }, "legacy:5");

    // 1 overflow > 2000-ID set (unique IDs: 11..2015, total unique across eligible = 2015).
    const overflowIds = Array.from({ length: 2005 }, (_, index) => 11 + index);
    const overflowRow = queue.push(queueModule.CommandNames.RetagFiles, { ids: overflowIds }, "legacy:overflow");

    // 1 started RetagFiles row — must never be touched.
    const startedRow = queue.push(queueModule.CommandNames.RetagFiles, { ids: [9001, 9002] }, "legacy:started");
    claim(startedRow, "retag-started-worker", new Date(), 60_000);

    // Scoped rows — must never be touched.
    const scopedArtist = queue.push(queueModule.CommandNames.RetagFiles, { ids: [8001], artistId: "artist-1" }, "legacy:artist");
    const scopedAlbum = queue.push(queueModule.CommandNames.RetagFiles, { albumId: "album-1", applyAll: true }, "legacy:album");
    const scopedLibrary = queue.push(queueModule.CommandNames.RetagFiles, { ids: [8002], library: true }, "legacy:library");
    const scopedStrip = queue.push(queueModule.CommandNames.RetagFiles, { ids: [8003], stripOnly: true }, "legacy:strip");
    const scopedDescribed = queue.push(queueModule.CommandNames.RetagFiles, { ids: [8004], description: "Manual retag" }, "legacy:desc");

    // Malformed rows — must never be touched.
    const malformedShapeInfo = dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, updated_at)
        VALUES ('RetagFiles', '[]', 0, 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run();
    const malformedShapeId = Number(malformedShapeInfo.lastInsertRowid);
    const malformedIdsInfo = dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, updated_at)
        VALUES ('RetagFiles', ?, 0, 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(JSON.stringify({ ids: [7001, -5] }));
    const malformedIdsId = Number(malformedIdsInfo.lastInsertRowid);

    const updatedEvents: number[] = [];
    let queueClearedEvents = 0;
    const onUpdated = (event: { id: number }) => updatedEvents.push(event.id);
    const onCleared = () => { queueClearedEvents += 1; };
    appEvents.on(AppEvent.COMMAND_UPDATED, onUpdated);
    appEvents.on(AppEvent.QUEUE_CLEARED, onCleared);

    try {
        const first = queue.coalesceQueuedRetagFiles();
        assert.deepEqual(first, { collapsed: 4, survivors: 2 });

        assert.deepEqual(updatedEvents, [frag1, frag2]);
        assert.equal(queueClearedEvents, 1);

        const expectedAllIds = Array.from({ length: 2015 }, (_, index) => index + 1);
        const survivor1 = queue.get(frag1);
        const survivor2 = queue.get(frag2);
        assert.deepEqual(survivor1?.payload.ids, expectedAllIds.slice(0, queueModule.RETAG_FILES_COALESCE_MAX_IDS));
        assert.deepEqual(survivor2?.payload.ids, expectedAllIds.slice(queueModule.RETAG_FILES_COALESCE_MAX_IDS));

        for (const deletedId of [frag3, frag4, frag5, overflowRow]) {
            assert.equal(queue.get(deletedId), null, `absorbed row #${deletedId} must be deleted`);
        }

        // Started, scoped, and malformed rows remain untouched.
        assert.equal(queue.get(startedRow)?.status, "started");
        assert.deepEqual(queue.get(startedRow)?.payload.ids, [9001, 9002]);
        assert.deepEqual(queue.get(scopedArtist)?.payload.ids, [8001]);
        assert.equal(queue.get(scopedArtist)?.payload.artistId, "artist-1");
        assert.equal(queue.get(scopedAlbum)?.payload.albumId, "album-1");
        assert.deepEqual(queue.get(scopedLibrary)?.payload.ids, [8002]);
        assert.deepEqual(queue.get(scopedStrip)?.payload.ids, [8003]);
        assert.deepEqual(queue.get(scopedDescribed)?.payload.ids, [8004]);
        const rawMalformedShape = dbModule.db.prepare("SELECT payload FROM commands WHERE id = ?").get(malformedShapeId) as { payload: string };
        assert.equal(rawMalformedShape.payload, "[]");
        const rawMalformedIds = dbModule.db.prepare("SELECT payload FROM commands WHERE id = ?").get(malformedIdsId) as { payload: string };
        assert.deepEqual(JSON.parse(rawMalformedIds.payload).ids, [7001, -5]);

        // Second run is strictly idempotent and emits no events.
        updatedEvents.length = 0;
        queueClearedEvents = 0;
        const second = queue.coalesceQueuedRetagFiles();
        assert.deepEqual(second, { collapsed: 0, survivors: 2 });
        assert.deepEqual(updatedEvents, []);
        assert.equal(queueClearedEvents, 0);

        // Executor startup calls coalesceQueuedRetagFiles() and logs only when collapsed > 0.
        const { CommandExecutor } = await import("./command-executor.js");
        const loop = t.mock.method(CommandExecutor as any, "loop", async () => {});
        const logs: string[] = [];
        const logMock = t.mock.method(console, "log", (...args: unknown[]) => {
            logs.push(args.map(String).join(" "));
        });
        try {
            await CommandExecutor.start();
            assert.equal(loop.mock.callCount(), 1);
            assert.equal(logs.some((line) => line.includes("Coalesced")), false, "startup must not log when collapsed === 0");
            CommandExecutor.stop();

            // Add 2 more fragmented queued ids-only rows and verify startup collapses & logs.
            queue.push(queueModule.CommandNames.RetagFiles, { ids: [3001, 3002] }, "legacy:startup-a");
            queue.push(queueModule.CommandNames.RetagFiles, { ids: [3002, 3003] }, "legacy:startup-b");
            logs.length = 0;
            await CommandExecutor.start();
            assert.equal(logs.some((line) => /Coalesced 2 queued RetagFiles/.test(line)), true);
        } finally {
            CommandExecutor.stop();
            logMock.mock.restore();
        }
    } finally {
        appEvents.off(AppEvent.COMMAND_UPDATED, onUpdated);
        appEvents.off(AppEvent.QUEUE_CLEARED, onCleared);
    }
});

test("enqueueOrCoalesceEnrichImportedFiles merges same-provider queued rows including albumVideoCover, deduplicates covers, enforces cap, and isolates different-provider, malformed, and started rows", () => {
    const queue = queueModule.CommandQueueManager;
    const enrichPayload = (id: number) => queue.get(id)?.payload as import("./command-bodies.js").EnrichImportedFilesCommand | undefined;
    const sampleVideoCover = {
        artistId: "artist-1",
        libraryId: 1,
        albumId: "album-1",
        albumDir: "/music/Artist/Album",
        libraryRoot: "/music",
        storedVideoCover: null,
        provider: "tidal",
        providerAlbumId: "alb-vc",
        releaseGroupMbid: "rg-1",
        releaseMbid: "rel-1",
    };
    const sampleVideoCover2 = {
        ...sampleVideoCover,
        albumId: "album-2",
        albumDir: "/music/Artist/Album 2",
        providerAlbumId: "alb-vc-2",
        releaseGroupMbid: "rg-2",
        releaseMbid: "rel-2",
    };
    const appleVideoCover1 = {
        ...sampleVideoCover,
        provider: "apple-music",
        providerAlbumId: "am-vc-1",
        albumDir: "/music/Artist/Apple 1",
    };
    const appleVideoCover2 = {
        ...sampleVideoCover,
        provider: "apple-music",
        providerAlbumId: "am-vc-2",
        albumDir: "/music/Artist/Apple 2",
    };

    assert.equal(queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Empty",
        fileIds: [],
        provider: "tidal",
        albumProviderIds: [],
        trackProviderIds: [],
    }), -1);

    // Same-provider queued rows coalesce and deduplicate fileIds / albumProviderIds / trackProviderIds.
    const first = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Album 1 by Artist",
        fileIds: [10, 20, 10],
        provider: "tidal",
        albumProviderIds: ["alb-1", "alb-1"],
        trackProviderIds: [],
    }, "import-enrichment:1");
    assert.ok(first > 0);

    const second = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Album 2 by Artist",
        fileIds: [20, 30, 40],
        provider: "tidal",
        albumProviderIds: ["alb-1", "alb-2"],
        trackProviderIds: ["trk-1"],
    }, "import-enrichment:2");
    assert.equal(second, first);

    const third = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Track 2 by Artist",
        fileIds: [40, 50],
        provider: "tidal",
        albumProviderIds: [],
        trackProviderIds: ["trk-1", "trk-2"],
    }, "import-enrichment:3");
    assert.equal(third, first);

    const tidalRows = dbModule.db.prepare("SELECT id, payload FROM commands WHERE name = 'EnrichImportedFiles' AND status = 'queued'")
        .all() as Array<{ id: number; payload: string }>;
    assert.equal(tidalRows.length, 1);
    const mergedPayload = JSON.parse(tidalRows[0].payload);
    assert.equal(mergedPayload.provider, "tidal");
    assert.deepEqual(mergedPayload.fileIds, [10, 20, 30, 40, 50]);
    assert.deepEqual(mergedPayload.albumProviderIds, ["alb-1", "alb-2"]);
    assert.deepEqual(mergedPayload.trackProviderIds, ["trk-1", "trk-2"]);

    // Different provider creates a separate queued row; tidal row stays untouched.
    const deezerRow = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Deezer Album",
        fileIds: [60, 61],
        provider: "deezer",
        albumProviderIds: ["dz-1"],
        trackProviderIds: [],
    }, "import-enrichment:4");
    assert.notEqual(deezerRow, first);
    assert.deepEqual(enrichPayload(first)?.fileIds, [10, 20, 30, 40, 50]);
    assert.deepEqual(enrichPayload(deezerRow)?.fileIds, [60, 61]);

    // Rows with albumVideoCover / albumVideoCovers coalesce into the same-provider queued row
    // and deduplicate identical (provider, providerAlbumId, albumDir) requests.
    const videoCoverRow = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Animated Cover Album",
        fileIds: [70, 71],
        provider: "tidal",
        albumProviderIds: ["alb-vc"],
        trackProviderIds: [],
        albumVideoCover: sampleVideoCover,
    }, "import-enrichment:5");
    assert.equal(videoCoverRow, first, "same-provider tidal row with albumVideoCover must coalesce");

    const videoCoverRowDup = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Animated Cover Album Duplicate + Second",
        fileIds: [71, 72],
        provider: "tidal",
        albumProviderIds: ["alb-vc", "alb-vc-2"],
        trackProviderIds: [],
        albumVideoCover: { ...sampleVideoCover },
        albumVideoCovers: [sampleVideoCover, sampleVideoCover2],
    }, "import-enrichment:5b");
    assert.equal(videoCoverRowDup, first);
    const mergedTidalAfterVc = enrichPayload(first);
    assert.deepEqual(mergedTidalAfterVc?.fileIds, [10, 20, 30, 40, 50, 70, 71, 72]);
    assert.equal(mergedTidalAfterVc?.albumVideoCover, undefined, "coalesced payload should use canonical albumVideoCovers[]");
    assert.deepEqual(mergedTidalAfterVc?.albumVideoCovers, [sampleVideoCover, sampleVideoCover2]);

    // Apple Music rows with albumVideoCover coalesce with each other but never with tidal/deezer.
    const appleFirst = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Apple Animated 1",
        fileIds: [81],
        provider: "apple-music",
        albumProviderIds: ["am-vc-1"],
        trackProviderIds: [],
        albumVideoCover: appleVideoCover1,
    }, "import-enrichment:am-1");
    const appleSecond = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Apple Animated 2",
        fileIds: [82],
        provider: "apple-music",
        albumProviderIds: ["am-vc-2"],
        trackProviderIds: [],
        albumVideoCover: appleVideoCover2,
    }, "import-enrichment:am-2");
    assert.notEqual(appleFirst, first);
    assert.notEqual(appleFirst, deezerRow);
    assert.equal(appleSecond, appleFirst);
    assert.deepEqual(enrichPayload(appleFirst)?.fileIds, [81, 82]);
    assert.deepEqual(enrichPayload(appleFirst)?.albumVideoCovers, [appleVideoCover1, appleVideoCover2]);

    // A later plain tidal row merges into `first` and preserves albumVideoCovers.
    const afterVc = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Plain Tidal After VC",
        fileIds: [80],
        provider: "tidal",
        albumProviderIds: ["alb-3"],
        trackProviderIds: [],
    }, "import-enrichment:6");
    assert.equal(afterVc, first);
    assert.deepEqual(enrichPayload(first)?.fileIds, [10, 20, 30, 40, 50, 70, 71, 72, 80]);
    assert.deepEqual(enrichPayload(first)?.albumVideoCovers, [sampleVideoCover, sampleVideoCover2]);

    // A malformed albumVideoCover payload must remain isolated and never merge into `first`.
    const malformedVcRow = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Malformed VC",
        fileIds: [88],
        provider: "tidal",
        albumProviderIds: ["alb-bad"],
        trackProviderIds: [],
        albumVideoCover: { bad: true } as unknown as typeof sampleVideoCover,
    }, "import-enrichment:bad-vc");
    assert.notEqual(malformedVcRow, first);
    assert.deepEqual(enrichPayload(first)?.fileIds, [10, 20, 30, 40, 50, 70, 71, 72, 80]);

    // A started EnrichImportedFiles row must never be mutated.
    dbModule.db.prepare("DELETE FROM commands").run();
    const running = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Running Enrich",
        fileIds: [101, 102],
        provider: "tidal",
        albumProviderIds: ["alb-run"],
        trackProviderIds: [],
    }, "import-enrichment:run");
    claim(running, "enrich-worker", new Date(), 60_000);
    assert.equal(queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Running Enrich Duplicate",
        fileIds: [101, 102],
        provider: "tidal",
        albumProviderIds: ["alb-run"],
        trackProviderIds: [],
    }, "import-enrichment:run"), running);
    const queuedAfterRunning = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Queued Next",
        fileIds: [103, 104],
        provider: "tidal",
        albumProviderIds: ["alb-next"],
        trackProviderIds: [],
    }, "import-enrichment:next");
    assert.notEqual(queuedAfterRunning, running);
    assert.deepEqual(enrichPayload(running)?.fileIds, [101, 102]);
    assert.deepEqual(enrichPayload(queuedAfterRunning)?.fileIds, [103, 104]);

    // Cap overflow (ENRICH_COALESCE_MAX_FILES = 250) starts a second queued row cleanly.
    dbModule.db.prepare("DELETE FROM commands").run();
    assert.equal(queueModule.ENRICH_COALESCE_MAX_FILES, 250);
    const capIds = Array.from({ length: 245 }, (_, index) => index + 1);
    const batchA = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Batch A",
        fileIds: capIds,
        provider: "tidal",
        albumProviderIds: ["alb-a"],
        trackProviderIds: [],
    }, "import-enrichment:batch-a");
    const overflowIds = Array.from({ length: 10 }, (_, index) => 300 + index);
    const batchB = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Batch B",
        fileIds: overflowIds,
        provider: "tidal",
        albumProviderIds: ["alb-b"],
        trackProviderIds: [],
    }, "import-enrichment:batch-b");
    assert.notEqual(batchB, batchA);
    assert.equal(enrichPayload(batchA)?.fileIds?.length, 245);
    assert.deepEqual(enrichPayload(batchB)?.fileIds, overflowIds);

    // Subsequent small batch coalesces into batchB (the row with room).
    const batchC = queue.enqueueOrCoalesceEnrichImportedFiles({
        title: "Batch C",
        fileIds: [901, 902],
        provider: "tidal",
        albumProviderIds: ["alb-c"],
        trackProviderIds: ["trk-c"],
    }, "import-enrichment:batch-c");
    assert.equal(batchC, batchB);
    assert.equal(enrichPayload(batchB)?.fileIds?.length, 12);
    assert.deepEqual(enrichPayload(batchB)?.albumProviderIds, ["alb-b", "alb-c"]);
    assert.deepEqual(enrichPayload(batchB)?.trackProviderIds, ["trk-c"]);
});

test("coalesceQueuedEnrichImportedFiles collapses fragmented per-provider rows including albumVideoCover, preserves started/malformed rows, enforces cap, and is idempotent", async (t) => {
    const queue = queueModule.CommandQueueManager;
    const { appEvents, AppEvent } = await import("./app-events.js");

    const sampleVideoCover = {
        artistId: "artist-vc",
        libraryId: 1,
        albumId: "album-vc",
        albumDir: "/music/Artist/VC",
        libraryRoot: "/music",
        storedVideoCover: null,
        provider: "tidal",
        providerAlbumId: "alb-vc",
        releaseGroupMbid: "rg-vc",
        releaseMbid: "rel-vc",
    };
    const sampleVideoCover2 = {
        ...sampleVideoCover,
        albumId: "album-vc-2",
        albumDir: "/music/Artist/VC 2",
        providerAlbumId: "alb-vc-2",
        releaseGroupMbid: "rg-vc-2",
        releaseMbid: "rel-vc-2",
    };

    // 4 fragmented tidal rows totaling 260 unique files (> 250 cap):
    // row1 (1..100), row2 (95..200 -> +100 = 200), row3 (201..255 -> 55 won't fit row1, starts bucket 2), row4 (256..260 -> fits row1! 200+5=205)
    const tidal1 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Tidal 1",
        fileIds: Array.from({ length: 100 }, (_, i) => i + 1),
        provider: "tidal",
        albumProviderIds: ["t-alb-1"],
        trackProviderIds: ["t-trk-1"],
    }, "enrich:t1");
    const tidal2 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Tidal 2",
        fileIds: Array.from({ length: 106 }, (_, i) => 95 + i),
        provider: "tidal",
        albumProviderIds: ["t-alb-1", "t-alb-2"],
        trackProviderIds: ["t-trk-2"],
    }, "enrich:t2");
    const tidal3 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Tidal 3",
        fileIds: Array.from({ length: 55 }, (_, i) => 201 + i),
        provider: "tidal",
        albumProviderIds: ["t-alb-3"],
        trackProviderIds: [],
    }, "enrich:t3");
    const tidal4 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Tidal 4",
        fileIds: [256, 257, 258, 259, 260],
        provider: "tidal",
        albumProviderIds: ["t-alb-4"],
        trackProviderIds: ["t-trk-4"],
    }, "enrich:t4");

    // 2 fragmented deezer rows -> collapse into 1 deezer survivor.
    const deezer1 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Deezer 1",
        fileIds: [501, 502],
        provider: "deezer",
        albumProviderIds: ["dz-1"],
        trackProviderIds: [],
    }, "enrich:d1");
    const deezer2 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Deezer 2",
        fileIds: [502, 503],
        provider: "deezer",
        albumProviderIds: ["dz-2"],
        trackProviderIds: ["dz-trk-1"],
    }, "enrich:d2");

    // Legacy singular albumVideoCover rows for the same provider coalesce and deduplicate.
    const videoCoverRow = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Tidal Video Cover 1",
        fileIds: [601, 602],
        provider: "tidal",
        albumProviderIds: ["t-vc"],
        trackProviderIds: [],
        albumVideoCover: sampleVideoCover,
    }, "enrich:vc");
    const videoCoverRow2 = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Tidal Video Cover 2 (dup + new)",
        fileIds: [602, 603],
        provider: "tidal",
        albumProviderIds: ["t-vc", "t-vc-2"],
        trackProviderIds: [],
        albumVideoCover: { ...sampleVideoCover },
        albumVideoCovers: [sampleVideoCover2],
    }, "enrich:vc2");
    const startedRow = queue.push(queueModule.CommandNames.EnrichImportedFiles, {
        title: "Started Tidal",
        fileIds: [701, 702],
        provider: "tidal",
        albumProviderIds: ["t-started"],
        trackProviderIds: [],
    }, "enrich:started");
    claim(startedRow, "enrich-started-worker", new Date(), 60_000);

    // Malformed rows that must never be touched:
    const malformedShapeId = Number(dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, updated_at)
        VALUES ('EnrichImportedFiles', '[]', 0, 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run().lastInsertRowid);
    const malformedIdsId = Number(dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, updated_at)
        VALUES ('EnrichImportedFiles', ?, 0, 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(JSON.stringify({
        title: "Bad IDs",
        fileIds: [801, -5],
        provider: "tidal",
        albumProviderIds: [],
        trackProviderIds: [],
    })).lastInsertRowid);
    const malformedVcId = Number(dbModule.db.prepare(`
        INSERT INTO commands (name, payload, priority, status, created_at, updated_at)
        VALUES ('EnrichImportedFiles', ?, 0, 'queued', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(JSON.stringify({
        title: "Bad VC",
        fileIds: [802],
        provider: "tidal",
        albumProviderIds: [],
        trackProviderIds: [],
        albumVideoCover: { provider: "tidal" },
    })).lastInsertRowid);

    const updatedEvents: number[] = [];
    let queueClearedEvents = 0;
    const onUpdated = (event: { id: number }) => updatedEvents.push(event.id);
    const onCleared = () => { queueClearedEvents += 1; };
    appEvents.on(AppEvent.COMMAND_UPDATED, onUpdated);
    appEvents.on(AppEvent.QUEUE_CLEARED, onCleared);

    try {
        const first = queue.coalesceQueuedEnrichImportedFiles();
        // tidal: 6 rows (1..4 + vc + vc2) -> 2 (tidal1 absorbs tidal2, tidal4, vc, vc2 => 205+3=208 <= 250; tidal3 has 55)
        // deezer: 2 -> 1 => collapsed: 5, survivors: 3
        assert.deepEqual(first, { collapsed: 5, survivors: 3 });
        assert.equal(queueClearedEvents, 1);
        assert.deepEqual(updatedEvents.sort((a, b) => a - b), [tidal1, deezer1].sort((a, b) => a - b));

        const enrichPayload = (id: number) => queue.get(id)?.payload as import("./command-bodies.js").EnrichImportedFilesCommand | undefined;
        const sTidal1 = enrichPayload(tidal1);
        const sTidal3 = enrichPayload(tidal3);
        const sDeezer1 = enrichPayload(deezer1);
        assert.ok(sTidal1 && sTidal3 && sDeezer1);
        assert.equal(sTidal1.fileIds?.length, 208);
        assert.deepEqual(sTidal1.albumProviderIds, ["t-alb-1", "t-alb-2", "t-alb-4", "t-vc", "t-vc-2"]);
        assert.deepEqual(sTidal1.trackProviderIds, ["t-trk-1", "t-trk-2", "t-trk-4"]);
        assert.equal(sTidal1.albumVideoCover, undefined);
        assert.deepEqual(sTidal1.albumVideoCovers, [sampleVideoCover, sampleVideoCover2]);
        assert.equal(sTidal3.fileIds?.length, 55);
        assert.deepEqual(sTidal3.albumProviderIds, ["t-alb-3"]);
        assert.deepEqual(sDeezer1.fileIds, [501, 502, 503]);
        assert.deepEqual(sDeezer1.albumProviderIds, ["dz-1", "dz-2"]);
        assert.deepEqual(sDeezer1.trackProviderIds, ["dz-trk-1"]);

        for (const deletedId of [tidal2, tidal4, videoCoverRow, videoCoverRow2, deezer2]) {
            assert.equal(queue.get(deletedId), null, `absorbed row #${deletedId} must be deleted`);
        }

        // Started and malformed rows remain untouched.
        assert.equal(queue.get(startedRow)?.status, "started");
        assert.deepEqual(enrichPayload(startedRow)?.fileIds, [701, 702]);
        const rawMalformedShape = dbModule.db.prepare("SELECT payload FROM commands WHERE id = ?").get(malformedShapeId) as { payload: string };
        assert.equal(rawMalformedShape.payload, "[]");
        const rawMalformedIds = dbModule.db.prepare("SELECT payload FROM commands WHERE id = ?").get(malformedIdsId) as { payload: string };
        assert.deepEqual(JSON.parse(rawMalformedIds.payload).fileIds, [801, -5]);
        const rawMalformedVc = dbModule.db.prepare("SELECT payload FROM commands WHERE id = ?").get(malformedVcId) as { payload: string };
        assert.deepEqual(JSON.parse(rawMalformedVc.payload).albumVideoCover, { provider: "tidal" });

        // Second run is strictly idempotent and emits no events.
        updatedEvents.length = 0;
        queueClearedEvents = 0;
        const second = queue.coalesceQueuedEnrichImportedFiles();
        assert.deepEqual(second, { collapsed: 0, survivors: 3 });
        assert.deepEqual(updatedEvents, []);
        assert.equal(queueClearedEvents, 0);

        // Complete startedRow so startup restart-recovery does not re-queue it
        // into the already-collapsed tidal batch before the no-op check.
        assert.equal(queue.complete(startedRow, "enrich-started-worker"), true);

        // Executor startup calls coalesceQueuedEnrichImportedFiles() and logs only when collapsed > 0.
        const { CommandExecutor } = await import("./command-executor.js");
        const loop = t.mock.method(CommandExecutor as any, "loop", async () => {});
        const logs: string[] = [];
        const logMock = t.mock.method(console, "log", (...args: unknown[]) => {
            logs.push(args.map(String).join(" "));
        });
        try {
            await CommandExecutor.start();
            assert.equal(loop.mock.callCount(), 1);
            assert.equal(logs.some((line) => line.includes("Coalesced")), false, "startup must not log when collapsed === 0");
            CommandExecutor.stop();

            // Add 2 fragmented queued EnrichImportedFiles rows for apple_music and verify startup collapses & logs.
            queue.push(queueModule.CommandNames.EnrichImportedFiles, {
                title: "AM 1",
                fileIds: [901, 902],
                provider: "apple_music",
                albumProviderIds: ["am-1"],
                trackProviderIds: [],
            }, "enrich:startup-a");
            queue.push(queueModule.CommandNames.EnrichImportedFiles, {
                title: "AM 2",
                fileIds: [902, 903],
                provider: "apple_music",
                albumProviderIds: ["am-2"],
                trackProviderIds: [],
            }, "enrich:startup-b");
            logs.length = 0;
            await CommandExecutor.start();
            assert.equal(logs.some((line) => /Coalesced 1 queued EnrichImportedFiles/.test(line)), true);
        } finally {
            CommandExecutor.stop();
            logMock.mock.restore();
        }
    } finally {
        appEvents.off(AppEvent.COMMAND_UPDATED, onUpdated);
        appEvents.off(AppEvent.QUEUE_CLEARED, onCleared);
    }
});
