import assert from "node:assert/strict";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("rename-work");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let queue: typeof import("./command-queue-manager.js");
let work: typeof import("./rename-work.js");
let context: typeof import("./command-context.js");
let config: typeof import("../config/config.js");
let ids: number[];
before(async () => {
    database = await openActiveSchemaDb();
    queue = await import("./command-queue-manager.js");
    work = await import("./rename-work.js");
    context = await import("./command-context.js");
    config = await import("../config/config.js");
    ids = Array.from({ length: 26 }, (_, i) => Number(database.db.prepare(`INSERT INTO TrackFiles
        (file_path, filename, relative_path, library_root, extension, file_type, library_slot)
        VALUES (?, ?, ?, ?, 'flac', 'track', 'stereo')`)
        .run(path.join(tempDir, `missing-${i}.flac`), `missing-${i}.flac`, `missing-${i}.flac`, tempDir).lastInsertRowid));
});
beforeEach(() => database.db.prepare("DELETE FROM commands").run());
after(() => closeActiveSchemaDb(database.dbModule, tempDir));
function claim(owner: string) {
    const id = queue.CommandQueueManager.push(queue.CommandNames.RenameFiles, { ids });
    return queue.CommandQueueManager.claimForExecution(id, owner, 60_000)!;
}

test("rename finishes one album and resumes the exact durable plan after reopen", async () => {
    const job = claim("rename-one");
    const finished = await work.runRenameWorkUnit(job, context.buildHandlerContext(), () => ids, false);
    assert.equal(finished.missing, 26);
    assert.equal((database.db.prepare("SELECT cursor, plan_complete FROM CommandRenamePlans WHERE command_id = ?").get(job.id) as { cursor: number; plan_complete: number }).cursor, 26);
    const stored = JSON.parse((database.db.prepare("SELECT result FROM CommandRenamePlans WHERE command_id = ?").get(job.id) as { result: string }).result) as { missing: number };
    stored.missing = 25;
    database.db.prepare("UPDATE CommandRenamePlans SET cursor = 25, result = ? WHERE command_id = ?").run(JSON.stringify(stored), job.id);
    database.db.prepare("UPDATE CommandRenameWork SET status = 'pending', result = NULL WHERE command_id = ? AND ordinal = 25").run(job.id);
    assert.equal(queue.CommandQueueManager.recoverOwnedCommand({
        id: job.id, workerId: job.worker_id!, reason: "process interrupted", maxAttempts: 5, retryDelayMs: 0,
    }).outcome, "requeued");
    database.dbModule.closeDatabase();
    database.dbModule.initDatabase();
    const next = queue.CommandQueueManager.claimForExecution(job.id, "rename-two", 60_000);
    assert.ok(next);
    const result = await work.runRenameWorkUnit(next, context.buildHandlerContext(), () => { throw new Error("Must not reselect scope"); }, false);
    assert.equal(result.missing, 26);
    assert.deepEqual(result.errors, []);
    assert.equal(await context.persistCommandOutcome(next, null), "completed");
});

test("rename refuses settings changes on a stored plan", async () => {
    const job = claim("settings-one");
    await work.runRenameWorkUnit(job, context.buildHandlerContext(), () => ids, false);
    const original = getPath();
    config.updateConfig("path", { music_path: path.join(tempDir, "changed-root") });
    try {
        await assert.rejects(work.runRenameWorkUnit(job, context.buildHandlerContext(), () => { throw new Error("must not reselect"); }, false), /settings changed/);
        assert.equal((database.db.prepare("SELECT cursor FROM CommandRenamePlans WHERE command_id = ?").get(job.id) as { cursor: number }).cursor, 26);
    } finally { config.updateConfig("path", original); }
});
function getPath() { return config.getConfigSection("path"); }

test("retired rename ownership cannot rename a file", async () => {
    const job = claim("retired-rename");
    const ctx = context.buildHandlerContext();
    ctx.yieldToEventLoop = async () => { queue.CommandQueueManager.fail(job.id, "Retired", job.worker_id!); };
    await assert.rejects(work.runRenameWorkUnit(job, ctx, () => ids, false), /ownership changed/);
    assert.equal((database.db.prepare("SELECT cursor FROM CommandRenamePlans WHERE command_id = ?").get(job.id) as { cursor: number }).cursor, 0);
    assert.equal((database.db.prepare("SELECT COUNT(*) AS n FROM CommandRenameWork WHERE command_id = ? AND status = 'settled'").get(job.id) as { n: number }).n, 0);
});

test("changed catalogue identity is refused and recorded without abandoning the rest of the plan", async () => {
    const job = claim("identity-one");
    const ctx = context.buildHandlerContext();
    let yields = 0;
    ctx.yieldToEventLoop = async () => {
        if (++yields === 1) database.db.prepare("UPDATE TrackFiles SET canonical_recording_mbid = 'changed-recording' WHERE id = ?").run(ids[25]);
    };
    try {
        const result = await work.runRenameWorkUnit(job, ctx, () => ids, false);
        assert.equal(result.missing, 25);
        assert.equal(result.errors.length, 1);
        assert.equal(result.errors[0].id, ids[25]);
        assert.match(result.errors[0].error, /changed catalogue identity/);
        assert.equal((database.db.prepare("SELECT cursor FROM CommandRenamePlans WHERE command_id = ?").get(job.id) as { cursor: number }).cursor, 26);
    } finally { database.db.prepare("UPDATE TrackFiles SET canonical_recording_mbid = NULL WHERE id = ?").run(ids[25]); }
});

test("multi-album rename avoids reloading CommandRenameWork per album and preserves restart and identity semantics", async (t) => {
    const insert = database.db.prepare(`INSERT INTO TrackFiles
        (file_path, filename, relative_path, library_root, extension, file_type, library_slot)
        VALUES (?, ?, ?, ?, 'flac', 'track', 'stereo')`);
    const multiIds: number[] = [];
    for (let albumIndex = 1; albumIndex <= 5; albumIndex += 1) {
        const folder = `rename-scale-album-${String(albumIndex).padStart(2, "0")}`;
        for (let trackIndex = 1; trackIndex <= 3; trackIndex += 1) {
            const name = `0${trackIndex}.flac`;
            const filePath = path.join(tempDir, folder, name);
            multiIds.push(Number(insert.run(filePath, name, `${folder}/${name}`, tempDir).lastInsertRowid));
        }
    }

    const capturePrepareSql = () => {
        const prepared: string[] = [];
        const origPrepare = Database.prototype.prepare;
        Database.prototype.prepare = (function patchedPrepare(this: Database.Database, sql: string) {
            prepared.push(sql);
            return origPrepare.call(this, sql);
        }) as typeof Database.prototype.prepare;
        return {
            prepared,
            restore: () => { Database.prototype.prepare = origPrepare; },
        };
    };

    try {
        // Fresh 5-album run: must never reload all CommandRenameWork rows or query TrackFiles one id at a time for folder grouping.
        const cmd1 = queue.CommandQueueManager.push(queue.CommandNames.RenameFiles, { ids: multiIds });
        const job1 = queue.CommandQueueManager.claimForExecution(cmd1, "rename-scale-1", 60_000)!;
        const cap1 = capturePrepareSql();
        let res1: Awaited<ReturnType<typeof work.runRenameWorkUnit>>;
        try {
            res1 = await work.runRenameWorkUnit(job1, context.buildHandlerContext(), () => multiIds, false);
        } finally {
            cap1.restore();
        }
        assert.equal(res1.missing, 15);
        assert.deepEqual(res1.errors, []);
        const fullWorkReloads1 = cap1.prepared.filter(sql => /SELECT file_id FROM CommandRenameWork/i.test(sql));
        assert.equal(fullWorkReloads1.length, 0, `expected 0 CommandRenameWork reloads on fresh run, got ${fullWorkReloads1.length}`);
        const singleRowFolderLookups1 = cap1.prepared.filter(sql => /^SELECT file_path FROM TrackFiles WHERE id = \?$/i.test(sql.trim()));
        assert.equal(singleRowFolderLookups1.length, 0, `expected 0 per-file TrackFiles folder queries, got ${singleRowFolderLookups1.length}`);
        const planned1 = (database.db.prepare(
            "SELECT file_id FROM CommandRenameWork WHERE command_id = ? ORDER BY ordinal",
        ).all(cmd1) as Array<{ file_id: number }>).map(row => row.file_id);
        assert.deepEqual(planned1, multiIds);

        // Interrupted after 2 albums (cursor = 6, album 3 appended, plan_complete = 0), reopen DB, drift identity on album 3, and resume.
        const cmd2 = queue.CommandQueueManager.push(queue.CommandNames.RenameFiles, { ids: multiIds });
        const job2 = queue.CommandQueueManager.claimForExecution(cmd2, "rename-restart-1", 60_000)!;
        const abortCtx = context.buildHandlerContext();
        abortCtx.yieldToEventLoop = async () => {
            const p = database.db.prepare("SELECT cursor FROM CommandRenamePlans WHERE command_id = ?").get(cmd2) as { cursor: number } | undefined;
            if (p && p.cursor >= 6) throw new Error("simulated rename crash after 2 albums");
        };
        await assert.rejects(
            work.runRenameWorkUnit(job2, abortCtx, () => multiIds, false),
            /simulated rename crash after 2 albums/,
        );
        const midPlan = database.db.prepare("SELECT cursor, total, plan_complete FROM CommandRenamePlans WHERE command_id = ?")
            .get(cmd2) as { cursor: number; total: number; plan_complete: number };
        assert.equal(midPlan.cursor, 6);
        assert.equal(midPlan.total, 9);
        assert.equal(midPlan.plan_complete, 0);
        assert.equal(queue.CommandQueueManager.recoverOwnedCommand({
            id: cmd2, workerId: job2.worker_id!, reason: "process interrupted", maxAttempts: 5, retryDelayMs: 0,
        }).outcome, "requeued");
        database.dbModule.closeDatabase();
        database.dbModule.initDatabase();

        // Drift identity on the first track of album 3 (already planned before restart).
        database.db.prepare("UPDATE TrackFiles SET canonical_recording_mbid = 'drifted-after-restart' WHERE id = ?").run(multiIds[6]);
        const resumedJob = queue.CommandQueueManager.claimForExecution(cmd2, "rename-restart-2", 60_000)!;
        const cap2 = capturePrepareSql();
        let res2: Awaited<ReturnType<typeof work.runRenameWorkUnit>>;
        try {
            res2 = await work.runRenameWorkUnit(resumedJob, context.buildHandlerContext(), () => multiIds, false);
        } finally {
            cap2.restore();
        }
        const fullWorkReloads2 = cap2.prepared.filter(sql => /SELECT file_id FROM CommandRenameWork/i.test(sql));
        assert.ok(fullWorkReloads2.length <= 1, `expected at most 1 CommandRenameWork load on resume, got ${fullWorkReloads2.length}`);
        const singleRowFolderLookups2 = cap2.prepared.filter(sql => /^SELECT file_path FROM TrackFiles WHERE id = \?$/i.test(sql.trim()));
        assert.equal(singleRowFolderLookups2.length, 0, `expected 0 per-file TrackFiles folder queries on resume, got ${singleRowFolderLookups2.length}`);
        assert.equal(res2.missing, 14);
        assert.equal(res2.errors.length, 1);
        assert.equal(res2.errors[0].id, multiIds[6]);
        assert.match(res2.errors[0].error, /changed catalogue identity/);
        const finalPlan = database.db.prepare("SELECT cursor, total, plan_complete FROM CommandRenamePlans WHERE command_id = ?")
            .get(cmd2) as { cursor: number; total: number; plan_complete: number };
        assert.deepEqual(finalPlan, { cursor: 15, total: 15, plan_complete: 1 });
        const planned2 = (database.db.prepare(
            "SELECT file_id FROM CommandRenameWork WHERE command_id = ? ORDER BY ordinal",
        ).all(cmd2) as Array<{ file_id: number }>).map(row => row.file_id);
        assert.deepEqual(planned2, multiIds);
    } finally {
        database.db.prepare("DELETE FROM TrackFiles WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(multiIds));
    }
});
