import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-scheduler-hardening-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.scheduler-hardening.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let queueModule: typeof import("./command-queue-manager.js");
let schedulerModule: typeof import("./command-executor.js");
let healthModule: typeof import("./health.js");

before(async () => {
    dbModule = await import("../../database.js");
    queueModule = await import("./command-queue-manager.js");
    healthModule = await import("./health.js");
    schedulerModule = await import("./command-executor.js");

    dbModule.initDatabase();
});

beforeEach(() => {
    dbModule.db.prepare("DELETE FROM commands").run();
});

after(() => {
    dbModule.closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

test("library-wide rescan does not treat a per-artist RescanFolders as the daily root scan", async () => {
    const taskState = await import("./task-state.js");
    queueModule.CommandQueueManager.push(
        queueModule.CommandNames.RescanFolders,
        { artistId: "bastille", artistIds: ["bastille"], filter: "matched" },
        "bastille",
    );
    assert.equal(taskState.hasActiveTask(queueModule.CommandNames.RescanFolders), true);
    assert.equal(taskState.hasActiveLibraryWideRescan(), false);

    queueModule.CommandQueueManager.push(
        queueModule.CommandNames.RescanFolders,
        { addNewArtists: false, filter: "known" },
        "rescan-folders",
    );
    assert.equal(taskState.hasActiveLibraryWideRescan(), true);
});

test("CheckHealth collects a real diagnostics snapshot and reports issue counts", async () => {
    const commandId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.CheckHealth,
        {},
    );

    const job = queueModule.CommandQueueManager.get(commandId);
    assert.ok(job);

    await (schedulerModule.CommandExecutor as any).processJob(job);

    const completed = queueModule.CommandQueueManager.get(commandId);
    assert.equal(completed?.status, "completed");
    const resultingSnapshot = healthModule.collectHealthDiagnosticsSnapshot();
    assert.equal(
        (completed?.payload as Record<string, unknown>)?.description,
        schedulerModule.formatHealthCheckDescription(resultingSnapshot),
    );
    assert.equal(resultingSnapshot.subsystems.database.lastDeepResult, null, "only a backup runs the deep check");
});

test("BackupDatabase is executed by the non-download command executor", async () => {
    const commandId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.BackupDatabase,
        {},
    );

    const job = queueModule.CommandQueueManager.get(commandId);
    assert.ok(job);
    await (schedulerModule.CommandExecutor as any).processJob(job);

    const completed = queueModule.CommandQueueManager.get(commandId);
    assert.equal(completed?.status, "completed");
    assert.match(String((completed?.payload as Record<string, unknown>)?.description || ""), /^Created database backup /);
    const backupsDir = path.join(tempDir, "Backups");
    const files = fs.readdirSync(backupsDir);
    assert.ok(files.some((fileName) => fileName.endsWith(".db")));
    assert.equal(files.some((fileName) => fileName.includes(".db.partial")), false);
});

