import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discogenius-watchdog-loop-'));
process.env.DB_PATH = path.join(tempDir, 'discogenius.watchdog-loop.test.db');
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DISCOGENIUS_DOWNLOAD_RECOVERY_RETRY_MS = '0';
process.env.DISCOGENIUS_DOWNLOAD_NO_PROGRESS_MS = '60000';
process.env.DISCOGENIUS_DOWNLOAD_LEASE_MS = '5000';
process.env.DISCOGENIUS_SCHEDULER_THREAD_LIMIT = '1';
process.env.DISCOGENIUS_MAX_CONCURRENT_IMPORTS = '1';

const databaseModule = await import('../../database.js');
databaseModule.initDatabase();
const { db } = databaseModule;
const { resetSqliteWriteGateContentionForTests } = await import('../../database/sqlite-write-mutex.js');
const { DownloadProcessorWorkerProxy } = await import('./download-processor.js');
const { CommandWorkerPool } = await import('../commands/worker/command-worker-pool.js');
const { CommandNames, CommandQueueManager } = await import('../commands/command-queue-manager.js');
const { appEvents, AppEvent } = await import('../commands/app-events.js');
const { withAlbumFolder } = await import('../commands/disk-admission.js');
const { presentFailure } = await import('../commands/failure-presentation.js');
const { collectHealthDiagnosticsSnapshot } = await import('../commands/health.js');

/** Stands in for the download worker thread: answers `initialize`, never
 * answers a queue kick (a busy worker), and exits when terminated. */
class FakeDownloadWorker extends EventEmitter {
    readonly posted: Array<{ kind: string; requestId: number }> = [];
    terminations = 0;

    postMessage(message: { kind: string; requestId: number }): void {
        this.posted.push(message);
        if (message.kind === 'initialize') {
            setImmediate(() => this.emit('message', { kind: 'response', requestId: message.requestId, ok: true }));
        }
    }

    async terminate(): Promise<number> {
        this.terminations += 1;
        setImmediate(() => this.emit('exit', 1));
        return 1;
    }

    unref(): void {}
}

type Harness = {
    proxy: any;
    workers: FakeDownloadWorker[];
    errors: string[];
    terminations: () => number;
    kick: (count: number) => void;
    settle: () => Promise<void>;
    dispose: () => void;
};

async function startProxy(): Promise<Harness> {
    const proxy = new DownloadProcessorWorkerProxy() as any;
    const workers: FakeDownloadWorker[] = [];
    proxy.spawnWorker = () => {
        const worker = new FakeDownloadWorker();
        workers.push(worker);
        return { worker, workerData: {} };
    };
    proxy.startWatchdog = () => {};
    const listeners = new Map(
        [AppEvent.COMMAND_ADDED, AppEvent.COMMAND_UPDATED, AppEvent.QUEUE_CLEARED, AppEvent.PROVIDER_AUTH_CHANGED]
            .map((event) => [event, appEvents.listeners(event)] as const),
    );
    const errors: string[] = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    console.warn = () => {};
    await proxy.initialize();
    const settle = async () => {
        for (let round = 0; round < 20; round += 1) {
            await new Promise((resolve) => setImmediate(resolve));
            if (proxy.restartInFlight) await proxy.restartInFlight;
        }
    };
    return {
        proxy,
        workers,
        errors,
        terminations: () => workers.reduce((total, worker) => total + worker.terminations, 0),
        kick: (count) => {
            for (let index = 0; index < count; index += 1) {
                appEvents.emit(AppEvent.COMMAND_ADDED, { id: 1_000 + index, type: CommandNames.DownloadTrack, status: 'queued', progress: 0 });
            }
        },
        settle,
        dispose: () => {
            console.error = originalError;
            console.warn = originalWarn;
            proxy.initialized = false;
            for (const [event, before] of listeners) {
                for (const listener of appEvents.listeners(event)) {
                    if (!before.includes(listener)) appEvents.removeListener(event, listener as (...args: unknown[]) => void);
                }
            }
        },
    };
}

function ownerFor(proxy: any, id: number, suffix: string): string {
    return `download-attempt:${proxy.workerGeneration}:${id}:${suffix}`;
}

function pushTrack(suffix: string): number {
    return CommandQueueManager.push(
        CommandNames.DownloadTrack,
        { provider: 'synthetic', providerId: `track-${suffix}`, type: 'track', title: `Track ${suffix}`, artist: 'Loop Fixture' },
        `track-${suffix}`,
    );
}

function sqlTime(ms: number): string {
    return new Date(ms).toISOString();
}

function relayErrors(errors: string[]): number {
    return errors.filter((line) => line.includes('Failed to relay queue kick')).length;
}

beforeEach(() => {
    db.prepare('DELETE FROM commands').run();
    resetSqliteWriteGateContentionForTests();
});

test('a handoff left by a dead worker with kicks pending converges instead of restarting the worker every tick', async () => {
    const harness = await startProxy();
    try {
        const { proxy } = harness;
        const id = pushTrack('dead-generation');
        const deadOwner = `download-attempt:dead-generation:${id}:x`;
        CommandQueueManager.claimForExecution(id, deadOwner, 5_000);
        const longAgo = Date.now() - 10 * 60_000;
        // The handoff is parked (importPending, nothing executed) but its
        // dead owner's lease and blocked marker did not survive: the shape
        // worker-loss recovery skips and the watchdog keeps flagging.
        db.prepare(`
            UPDATE commands
            SET payload = json_set(payload,
                    '$.downloadState', json('{"state":"importPending"}'),
                    '$.downloadImportHandoff', json(?)),
                progress_phase = 'waiting to import', blocked_reason = NULL,
                heartbeat_at = ?, last_progress_at = ?, lease_expires_at = ?
            WHERE id = ?
        `).run(
            JSON.stringify({ importPayload: { type: 'track', provider: 'synthetic', providerId: 'track-dead-generation', path: tempDir }, resolved: { title: 'T', artist: 'A', cover: null } }),
            sqlTime(longAgo), sqlTime(longAgo), sqlTime(longAgo + 5_000), id,
        );

        for (let tick = 0; tick < 5; tick += 1) {
            harness.kick(3);
            await proxy.runWatchdogOnce();
            await harness.settle();
        }

        assert.equal(harness.terminations(), 0, 'a healthy worker is never terminated for a dead owner');
        assert.equal(relayErrors(harness.errors), 0);
        const row = CommandQueueManager.get(id)!;
        const payload = row.payload as { downloadState?: { state?: string }; downloadImportHandoff?: { reparkCount?: number } };
        assert.equal(row.status, 'started');
        assert.equal(row.worker_id, null, 'the handoff is ownerless so the live worker can adopt it');
        assert.equal(payload.downloadState?.state, 'importPending');
        assert.equal(payload.downloadImportHandoff?.reparkCount, 1, 'settled once, counted once, never re-flagged');
    } finally {
        harness.dispose();
    }
});

test('a hung attempt is handled once per worker generation and kicks during the restart are coalesced', async () => {
    const harness = await startProxy();
    try {
        const { proxy } = harness;
        const id = pushTrack('hung');
        let failedError: string | null = null;
        for (let generation = 1; generation <= 4 && !failedError; generation += 1) {
            const started = Date.now() - 2 * 60_000;
            const owner = ownerFor(proxy, id, `g${generation}`);
            db.prepare(`UPDATE commands SET retry_after = NULL WHERE id = ?`).run(id);
            assert.ok(CommandQueueManager.claimForExecution(id, owner, 600_000, new Date(started)), `generation ${generation} claims`);
            const worker = harness.workers.at(-1)!;
            worker.emit('message', { kind: 'alive' });

            assert.equal(await proxy.runWatchdogOnce(), true);
            // Kicks that arrive while the worker is terminating and restarting.
            harness.kick(5);
            assert.equal(await proxy.runWatchdogOnce(), false, 'the same evidence is not flagged twice');
            await harness.settle();

            assert.equal(worker.terminations, 1);
            const replacement = harness.workers.at(-1)!;
            assert.notEqual(replacement, worker);
            assert.deepEqual(
                replacement.posted.map((message) => message.kind),
                ['initialize', 'processQueue'],
                'five kicks become one kick after the replacement is ready',
            );
            const row = CommandQueueManager.get(id)!;
            assert.ok(row.status === 'failed' || row.status === 'queued', `recovery settled the flagged attempt (status ${row.status})`);
            assert.equal(await proxy.runWatchdogOnce(), false, 'the new generation is not punished for the old evidence');
            if (row.status === 'failed') failedError = row.error ?? null;
        }

        assert.equal(harness.terminations(), 3, 'three attempts, then a visible failure');
        assert.equal(relayErrors(harness.errors), 0);
        assert.equal(presentFailure(failedError)?.category, 'interrupted');
    } finally {
        harness.dispose();
    }
});

test('time queued for a folder lock or permit does not count as stopped progress', async () => {
    const harness = await startProxy();
    let releaseFolder!: () => void;
    let waiter: Promise<unknown> | null = null;
    try {
        const { proxy } = harness;
        const id = pushTrack('waiting');
        const t0 = Date.now();
        CommandQueueManager.claimForExecution(id, ownerFor(proxy, id, 'w'), 5_000, new Date(t0));
        const worker = harness.workers.at(-1)!;
        worker.emit('message', {
            kind: 'status',
            status: { isPaused: false, processing: true, activeDownloads: 0, activeDownloadIds: [], activeImports: 1, activeImportIds: [id] },
        });

        const folder = path.join(tempDir, 'Loop Fixture', 'Album');
        const held = new Promise<void>((resolve) => { releaseFolder = resolve; });
        let holding!: () => void;
        const acquired = new Promise<void>((resolve) => { holding = resolve; });
        const holder = withAlbumFolder(folder, { role: 'retag', commandId: 999_999 }, async () => { holding(); await held; });
        await acquired;
        waiter = withAlbumFolder(folder, { role: 'import', commandId: id }, async () => {});

        const tick = (seconds: number) => {
            worker.emit('message', { kind: 'alive' });
            return proxy.runWatchdogOnce(new Date(t0 + seconds * 1_000));
        };
        assert.equal(await tick(10), false);
        assert.equal(await tick(40), false);
        assert.equal(await tick(70), false, 'waiting 60 s is not 60 s without progress');

        releaseFolder();
        await holder;
        await waiter;
        waiter = null;
        assert.equal(await tick(100), false, '100 s elapsed, 60 s of it waiting');
        assert.equal(await tick(130), true, '70 s without progress or a wait');
        assert.equal(worker.terminations, 1);
    } finally {
        releaseFolder?.();
        await waiter;
        harness.dispose();
    }
});

test('boot with leftover expired leases reaches clean command and import health without DB edits', async (t) => {
    const longAgo = Date.now() - 3 * 60 * 60_000;
    const recent = Date.now() - 30_000;
    for (const suffix of ['a', 'b', 'c']) {
        const id = CommandQueueManager.push(CommandNames.RefreshMetadata, {}, `refresh-${suffix}`);
        CommandQueueManager.claimForExecution(id, `command-attempt:1:${id}:previous-boot`, 60_000, new Date(longAgo));
        db.prepare('UPDATE commands SET last_progress_at = ? WHERE id = ?').run(sqlTime(recent), id);
    }
    for (const suffix of ['import-1', 'import-2']) {
        const id = pushTrack(suffix);
        CommandQueueManager.claimForExecution(id, `download-attempt:previous-boot:${id}:x`, 5_000, new Date(longAgo));
        db.prepare(`
            UPDATE commands
            SET payload = json_set(payload,
                    '$.downloadState', json('{"state":"importing"}'),
                    '$.downloadImportHandoff', json(?)),
                progress_phase = 'importing'
            WHERE id = ?
        `).run(JSON.stringify({
            readyAt: new Date().toISOString(),
            importPayload: { type: 'track', provider: 'synthetic', providerId: `track-${suffix}`, path: tempDir },
            resolved: { title: 'T', artist: 'A', cover: null },
            executionStartedAt: sqlTime(longAgo),
            mutationCheckpoint: 1,
        }), id);
    }

    const before = collectHealthDiagnosticsSnapshot();
    assert.match(before.issues.find((issue) => issue.scope === 'commands.queue')?.message ?? '', /3 stopped without finishing/);
    assert.match(before.issues.find((issue) => issue.scope === 'imports.health')?.message ?? '', /2 imports have made no progress/);

    const { CommandExecutor } = await import('../commands/command-executor.js');
    t.mock.method(CommandExecutor as any, 'loop', async () => {});
    await CommandExecutor.start();
    CommandExecutor.stop();
    const harness = await startProxy();
    try {
        await harness.settle();
        const after = collectHealthDiagnosticsSnapshot();
        assert.equal(after.issues.some((issue) => issue.scope === 'commands.queue'), false);
        assert.equal(after.issues.some((issue) => issue.scope === 'imports.health'), false);
        const imports = db.prepare(`
            SELECT json_extract(payload, '$.downloadImportHandoff.reparkCount') AS reparks
            FROM commands WHERE name = ? ORDER BY id
        `).all(CommandNames.DownloadTrack) as Array<{ reparks: number }>;
        assert.deepEqual(imports.map((row) => row.reparks), [1, 1]);
    } finally {
        harness.dispose();
    }
});

afterEach(() => {
    db.prepare('DELETE FROM commands').run();
});

function waitsToImportAgain(id: number): boolean {
    const row = CommandQueueManager.get(id)!;
    const payload = row.payload as { downloadState?: { state?: string }; downloadImportHandoff?: { reparkCount?: number } };
    return row.status === 'started' && row.worker_id == null
        && payload.downloadState?.state === 'importPending' && payload.downloadImportHandoff?.reparkCount === 1;
}

type SettledImport = { kind: string; commandId: number; error?: { name: string; message: string } };

/** A pool with one task worker, which a task holds, and what a download worker hears about its import. */
async function withBusyTaskWorker(body: (context: {
    harness: Harness;
    askForImport: (behavior: string) => number;
    settled: (id: number) => Promise<SettledImport>;
}) => Promise<void>): Promise<void> {
    const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    CommandWorkerPool.configureTestWorkerEntry(
        new URL(`../commands/worker/command-worker-liveness.fixture${extension}`, import.meta.url).href);
    CommandWorkerPool.start();
    const task = CommandWorkerPool.run({ id: 900_000, name: 'RefreshArtist', payload: { testBehavior: 'hang' } } as never)
        .catch(() => {});
    const harness = await startProxy();
    try {
        await body({
            harness,
            askForImport: (testBehavior) => {
                const id = pushTrack(`import-${testBehavior}`);
                const owner = ownerFor(harness.proxy, id, 'import');
                CommandQueueManager.claimForExecution(id, owner, 60_000);
                CommandQueueManager.updateState(id, {
                    workerId: owner,
                    progressPhase: 'importing',
                    payloadPatch: {
                        downloadState: { state: 'importing' },
                        downloadImportHandoff: {
                            importPayload: { type: 'track', provider: 'synthetic', providerId: `import-${testBehavior}`, path: tempDir },
                            executionStartedAt: new Date().toISOString(),
                        },
                    } as never,
                });
                harness.workers[0].emit('message', {
                    kind: 'runImport',
                    job: { id, name: CommandNames.ImportDownload, worker_id: owner, payload: { testBehavior } },
                });
                return id;
            },
            settled: async (id) => {
                for (;;) {
                    const message = (harness.workers[0].posted as unknown as SettledImport[])
                        .find((entry) => entry.kind === 'importSettled' && entry.commandId === id);
                    if (message) return message;
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
            },
        });
    } finally {
        harness.dispose();
        await CommandWorkerPool.stop();
        await task;
        CommandWorkerPool.configureTestWorkerEntry(null);
    }
}

test('an import runs while a task holds every task worker', { timeout: 60_000 }, async () => {
    await withBusyTaskWorker(async ({ askForImport, settled }) => {
        const id = askForImport('complete');
        assert.deepEqual(await settled(id), { kind: 'importSettled', commandId: id });
    });
});

test('an import whose worker dies waits to be imported again', { timeout: 60_000 }, async () => {
    await withBusyTaskWorker(async ({ askForImport, settled }) => {
        const id = askForImport('crash');
        assert.match((await settled(id)).error?.message ?? '', /exited with code 19/);
        assert.equal(waitsToImportAgain(id), true);
    });
});

test('an import that hangs is stopped alone and waits to be imported again', { timeout: 60_000 }, async () => {
    await withBusyTaskWorker(async ({ harness, askForImport, settled }) => {
        const t0 = Date.now();
        const id = askForImport('hang');
        const download = pushTrack('beside-the-import');
        CommandQueueManager.claimForExecution(download, ownerFor(harness.proxy, download, 'd'), 600_000, new Date(t0 + 119_000));

        assert.equal(await harness.proxy.runWatchdogOnce(new Date(t0 + 1_000)), false);
        assert.equal(await harness.proxy.runWatchdogOnce(new Date(t0 + 120_000)), true);

        assert.match((await settled(id)).error?.message ?? '', /stopped by the watchdog/);
        await harness.settle();
        assert.equal(waitsToImportAgain(id), true);
        assert.equal(harness.terminations(), 0, 'the download worker goes on');
        assert.equal(CommandQueueManager.get(download)?.worker_id, ownerFor(harness.proxy, download, 'd'));
    });
});

test('an import is stopped before the download of a dead download worker starts again', { timeout: 60_000 }, async () => {
    await withBusyTaskWorker(async ({ harness, askForImport, settled }) => {
        const id = askForImport('hang');
        await harness.workers[0].terminate();
        assert.match((await settled(id)).error?.message ?? '', /exited unexpectedly/);
        await harness.settle();
        assert.equal(harness.workers.length, 2, 'a new download worker started');
        assert.equal(waitsToImportAgain(id), true);
    });
});
