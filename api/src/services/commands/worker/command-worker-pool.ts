import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

import { readIntEnv } from "../../../utils/env.js";
import { resolveWorkerEntry } from "../../../utils/worker-entry.js";
import { mediaFileLockWorkerData, MEDIA_FILE_LOCK_OWNER_KEY, releaseExitedMediaFileOwner } from "../../mediafiles/media-file-lock.js";
import { markThreadInPlaceUndosOrphaned } from "../../mediafiles/in-place-tag-undo.js";
import { diskAdmissionWorkerData, DISK_ADMISSION_OWNER_KEY, releaseExitedDiskAdmissionOwner } from "../disk-admission.js";
import { providerRequestWorkerData } from "../../providers/provider-request-state.js";
import {
    forceReleaseSqliteWriteMutexOwner,
    isSqliteWriteMutexWaiter,
    SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY,
    sqliteWriteMutexWorkerData,
} from "../../../database/sqlite-write-mutex.js";
import { appEvents, type AppEvent } from "../app-events.js";
import type {CommandModel} from "../command-model.js";
import type { PageDeletionName } from "../../mediafiles/page-deletions.js";
import { libraryFoldersChanged, libraryVideoArtistChanged } from "../../media-servers/library-changes.js";
import {
    COMMAND_WORKER_MARKER,
    COMMAND_WORKER_ID,
    type MainToWorkerMessage,
    type WorkerToMainMessage,
} from "./command-worker-protocol.js";

/**
 * Main-thread pool of command worker threads — the off-thread execution backend
 * for the `CommandExecutor` and for the imports of the download worker. Each
 * worker runs one command handler at a time on its own OS thread + DB
 * connection, so heavy synchronous better-sqlite3 / CPU work never blocks the
 * main thread's HTTP + SSE loop. There is a worker for every task and every
 * import that may run at once, so neither waits for the other.
 *
 * Always on in the running app — the pool is started unconditionally at boot
 * with no single/multi toggle. Callers dispatch to the pool when it
 * `isActive()` (i.e. started); otherwise they run the work in-process. The only
 * context where the pool isn't started is unit tests that exercise handler
 * logic directly. See `CommandExecutor`.
 */

const MAX_CONCURRENT_TASKS = readIntEnv("DISCOGENIUS_SCHEDULER_THREAD_LIMIT", 3, 1);
export const MAX_CONCURRENT_IMPORTS = readIntEnv("DISCOGENIUS_MAX_CONCURRENT_IMPORTS", 2, 1);

/** Optional per-run hooks. `onProgress` receives ImportDownload progress states. */
export interface JobRunOptions {
    onProgress?: (state: unknown) => void;
    leaseMs?: number;
    heartbeatMs?: number;
}

export interface CommandWorkerSnapshot {
    workerId: string;
    busy: boolean;
    currentCommandId: number | null;
    executionToken: string | null;
    lastSeenAt: string;
    commandStartedAt: string | null;
}

export interface CommandWorkerPoolSnapshot {
    started: boolean;
    queuedJobs: number;
    workers: CommandWorkerSnapshot[];
}

/**
 * Marker for jobs interrupted by pool shutdown (deploy/restart), as opposed to
 * jobs that genuinely failed. Callers use this to leave the command row in
 * 'started' so boot recovery re-queues it immediately instead of persisting a
 * failure that waits for the next due-check.
 */
export const POOL_SHUTDOWN_MESSAGE = "Job worker pool shutting down";

/** The command did not end by itself: its worker was stopped or died. */
export class CommandInterruptedError extends Error {
    override name = "CommandInterruptedError";
}

export function isPoolShutdownError(error: unknown): boolean {
    return error instanceof Error && error.message === POOL_SHUTDOWN_MESSAGE;
}

interface JobSettle {
    commandId: number;
    executionToken?: string;
    resolve: () => void;
    reject: (error: Error) => void;
    onProgress?: (state: unknown) => void;
    leaseMs?: number;
    heartbeatMs?: number;
}

interface PoolWorker {
    worker: Worker;
    workerId: string;
    busy: boolean;
    lastSeenAt: number;
    commandStartedAt?: number;
    exited: boolean;
    forcedExitError?: Error;
    sqliteWriteMutexOwnerToken: number;
    mediaFileLockOwnerToken: number;
    diskAdmissionOwnerToken: number;
    settle?: JobSettle;
}

interface QueuedJob extends JobSettle {
    job: CommandModel;
}

export class CommandWorkerPool {
    private static workers: PoolWorker[] = [];
    private static queue: QueuedJob[] = [];
    private static pageDeletionThreads = new Set<Worker>();
    private static started = false;
    private static testWorkerEntryUrl: string | null = null;

    /**
     * Whether the worker pool is running. True in the live app (started at boot),
     * false in unit tests that never call start() — those run handlers in-process.
     * Callers use this to decide between off-thread dispatch and in-process run.
     */
    static isActive(): boolean {
        return this.started;
    }

    private static resolveSpawn(workerId: string): { entry: string; workerData: Record<string, unknown> } {
        const { entry, workerData } = resolveWorkerEntry(import.meta.url, "command-worker-entry", {
            [COMMAND_WORKER_MARKER]: true,
            [COMMAND_WORKER_ID]: workerId,
            ...sqliteWriteMutexWorkerData(),
            ...mediaFileLockWorkerData(),
            ...diskAdmissionWorkerData(),
            ...providerRequestWorkerData(),
        });
        if (this.testWorkerEntryUrl) workerData.__entry = this.testWorkerEntryUrl;
        return { entry, workerData };
    }

    static start(): void {
        if (this.started || this.stopping) return;
        this.started = true;

        for (let i = 0; i < MAX_CONCURRENT_TASKS; i++) {
            this.spawnWorker();
        }
        console.log(`🧵 Command worker pool started (${MAX_CONCURRENT_TASKS} for tasks, up to ${MAX_CONCURRENT_IMPORTS} more for imports)`);
    }

    /**
     * Test seam for deterministic crash/hang fixtures. It cannot replace a
     * running pool and is deliberately not read from runtime configuration.
     */
    static configureTestWorkerEntry(entryUrl: string | null): void {
        if (this.started) {
            throw new Error("Cannot replace the command worker entry while the pool is running");
        }
        this.testWorkerEntryUrl = entryUrl;
    }

    private static stopping = false;

    static async stop(options: { drain?: boolean; drainTimeoutMs?: number } = {}): Promise<void> {
        if (!this.started) return;
        this.stopping = true;
        this.started = false;

        // Reject anything still queued; in-flight jobs are rejected on worker exit.
        for (const queued of this.queue.splice(0)) {
            queued.reject(new Error(POOL_SHUTDOWN_MESSAGE));
        }

        // The file journal finishes or undoes a deletion that this interrupts.
        for (const thread of this.pageDeletionThreads) void thread.terminate();
        const workers = this.workers.splice(0);
        await Promise.all(workers.map(async (entry) => {
            try {
                if (options.drain && entry.busy && entry.settle) {
                    const commandId = entry.settle.commandId;
                    await new Promise<void>(resolve => {
                        const finish = () => {
                            clearTimeout(timer);
                            entry.worker.off("message", onMessage);
                            entry.worker.off("exit", finish);
                            entry.worker.off("error", finish);
                            resolve();
                        };
                        const onMessage = (message: WorkerToMainMessage) => {
                            if ((message.kind === "done" || message.kind === "error") && message.commandId === commandId) finish();
                        };
                        const timer = setTimeout(() => {
                            console.warn(`[CommandWorkerPool] Drain timeout for command #${commandId}; preserving interruption evidence`);
                            finish();
                        }, options.drainTimeoutMs ?? 60_000);
                        entry.worker.on("message", onMessage);
                        entry.worker.once("exit", finish);
                        entry.worker.once("error", finish);
                    });
                }
                entry.worker.postMessage({ kind: "shutdown" } satisfies MainToWorkerMessage);
                await entry.worker.terminate();
            } catch {
                // best-effort shutdown
            }
        }));
        this.stopping = false;
        console.log("🧵 Command worker pool stopped");
    }

    /**
     * Run a command on a worker thread. Resolves when the handler completes,
     * rejects if it throws or the worker dies. The callers bound how many run at
     * once, so the queue is a safety valve rather than the normal path.
     */
    static run(job: CommandModel, options: JobRunOptions = {}): Promise<void> {
        if (this.stopping) return Promise.reject(new Error(POOL_SHUTDOWN_MESSAGE));
        if (!this.started) {
            // Lazily start so callers don't depend on init ordering.
            this.start();
        }
        return new Promise<void>((resolve, reject) => {
            const queued: QueuedJob = {
                job,
                commandId: job.id,
                resolve,
                reject,
                onProgress: options.onProgress,
                leaseMs: options.leaseMs,
                heartbeatMs: options.heartbeatMs,
            };
            const idle = this.workers.find((entry) => !entry.busy)
                ?? (this.workers.length < MAX_CONCURRENT_TASKS + MAX_CONCURRENT_IMPORTS ? this.spawnWorker() : undefined);
            if (idle) {
                this.assign(idle, queued);
            } else {
                this.queue.push(queued);
            }
        });
    }

    private static assign(entry: PoolWorker, queued: QueuedJob): void {
        entry.busy = true;
        entry.commandStartedAt = Date.now();
        entry.settle = {
            commandId: queued.commandId,
            executionToken: queued.job.worker_id ?? undefined,
            resolve: queued.resolve,
            reject: queued.reject,
            onProgress: queued.onProgress,
            leaseMs: queued.leaseMs,
            heartbeatMs: queued.heartbeatMs,
        };
        entry.worker.postMessage({
            kind: "run",
            job: queued.job,
            leaseMs: queued.leaseMs,
            heartbeatMs: queued.heartbeatMs,
        } satisfies MainToWorkerMessage);
    }

    private static drainQueue(entry: PoolWorker): void {
        const next = this.queue.shift();
        if (next) {
            this.assign(entry, next);
        }
    }

    /**
     * Run a deletion that a page waits for. It gets an extra thread, because
     * commands can keep the pool busy for minutes.
     */
    static async runPageDeletion(name: PageDeletionName, args: unknown[]): Promise<unknown> {
        let thread: Worker | undefined;
        try {
            return await new Promise<unknown>((resolve, reject) => {
                thread = this.createWorker(reject).worker;
                this.pageDeletionThreads.add(thread);
                thread.on("message", (message: WorkerToMainMessage) => {
                    if (message.kind === "pageDeletionDone") resolve(message.value);
                    else if (message.kind === "pageDeletionFailed") {
                        reject(Object.assign(new Error(message.message), { status: message.status }));
                    }
                });
                thread.postMessage({ kind: "pageDeletion", name, args } satisfies MainToWorkerMessage);
            });
        } finally {
            if (thread) {
                this.pageDeletionThreads.delete(thread);
                void thread.terminate();
            }
        }
    }

    private static createWorker(onExit: (error: Error, entry: PoolWorker) => void): PoolWorker {
        const workerId = `command-worker:${process.pid}:${randomUUID()}`;
        const { entry, workerData } = this.resolveSpawn(workerId);
        const worker = new Worker(entry, { workerData });
        const workerThreadId = worker.threadId;
        const poolWorker: PoolWorker = {
            worker,
            workerId,
            busy: false,
            lastSeenAt: Date.now(),
            exited: false,
            sqliteWriteMutexOwnerToken: Number(workerData[SQLITE_WRITE_MUTEX_OWNER_WORKER_DATA_KEY]) || 0,
            mediaFileLockOwnerToken: Number(workerData[MEDIA_FILE_LOCK_OWNER_KEY]) || 0,
            diskAdmissionOwnerToken: Number(workerData[DISK_ADMISSION_OWNER_KEY]) || 0,
        };

        worker.on("message", (message: WorkerToMainMessage) => this.handleMessage(poolWorker, message));
        worker.on("error", (error) => onExit(error, poolWorker));
        worker.on("exit", (code) => {
            markThreadInPlaceUndosOrphaned(workerThreadId);
            releaseExitedMediaFileOwner(poolWorker.mediaFileLockOwnerToken);
            releaseExitedDiskAdmissionOwner(poolWorker.diskAdmissionOwnerToken);
            forceReleaseSqliteWriteMutexOwner(poolWorker.sqliteWriteMutexOwnerToken);
            onExit(
                new Error(
                    code === 0
                        ? "Job worker exited unexpectedly with code 0"
                        : `Job worker exited with code ${code}`,
                ),
                poolWorker,
            );
        });
        return poolWorker;
    }

    private static spawnWorker(): PoolWorker {
        const worker = this.createWorker((error, entry) => this.handleWorkerExit(entry, error));
        this.workers.push(worker);
        return worker;
    }

    private static handleMessage(entry: PoolWorker, message: WorkerToMainMessage): void {
        // `error` and `exit` can both fire for one worker. Once the first signal
        // recovered its command and removed the worker, ignore all late
        // messages from that physical thread.
        if (entry.exited || entry.forcedExitError) return;
        entry.lastSeenAt = Date.now();
        switch (message.kind) {
            case "ready":
                break;
            case "heartbeat":
                // The worker itself renewed the durable DB lease. This message
                // provides independent worker last-seen/current-command
                // evidence for diagnostics and watchdog decisions.
                if (
                    entry.settle
                    && entry.settle.commandId === message.commandId
                    && (!message.physicalWorkerId || message.physicalWorkerId === entry.workerId)
                ) {
                    entry.lastSeenAt = Date.parse(message.sentAt) || Date.now();
                }
                break;
            case "event":
                // Re-emit on the main appEvents so SSE + main-thread listeners
                // (curation/download) see worker-originated events.
                appEvents.emit(message.event as AppEvent, message.payload as never);
                break;
            case "importProgress":
                if (entry.settle && entry.settle.commandId === message.commandId) {
                    entry.settle.onProgress?.(message.state);
                }
                break;
            case "mediaServerChange":
                if (message.folders && message.folders.length > 0) {
                    libraryFoldersChanged(...message.folders);
                }
                if (message.videoArtist) {
                    libraryVideoArtistChanged(message.videoArtist);
                }
                break;
            case "done":
                this.finishJob(entry, message.commandId, null);
                break;
            case "error":
                this.finishJob(entry, message.commandId, Object.assign(new Error(message.message), message.name ? { name: message.name } : {}));
                break;
        }
    }

    private static finishJob(entry: PoolWorker, commandId: number, error: Error | null): void {
        const settle = entry.settle;
        // A late result must never release a worker that is already associated
        // with a different command.
        if (!settle || settle.commandId !== commandId) {
            return;
        }
        entry.busy = false;
        entry.commandStartedAt = undefined;
        entry.settle = undefined;

        if (error) settle.reject(error);
        else settle.resolve();

        this.drainQueue(entry);
    }

    private static handleWorkerExit(entry: PoolWorker, error: Error): void {
        if (entry.exited) return;
        entry.exited = true;
        // A worker that dies holding the write lock would otherwise stop the
        // whole process writing, forever.
        // Reject the in-flight job (if any) and replace the dead worker so the
        // pool stays at full size. When the pool is stopping (deploy/restart),
        // the worker exit is expected — report it as a shutdown interruption so
        // the executor leaves the command 'started' for boot re-queue instead of
        // marking it failed.
        const settle = entry.settle;
        entry.settle = undefined;
        entry.commandStartedAt = undefined;
        if (settle) {
            settle.reject(this.started ? new CommandInterruptedError((entry.forcedExitError ?? error).message) : new Error(POOL_SHUTDOWN_MESSAGE));
        }

        const index = this.workers.indexOf(entry);
        if (index !== -1) {
            this.workers.splice(index, 1);
        }

        if (this.started) {
            console.error("🧵 Command worker died, respawning:", error.message);
            // A freshly spawned worker is idle — pull any queued work onto it.
            this.drainQueue(this.spawnWorker());
        }
    }

    /**
     * Terminate the worker currently executing a specific owned attempt. The
     * pool exit handler rejects that run and immediately restores capacity.
     */
    static abortCommand(commandId: number, executionToken?: string, reason = "Command execution aborted"): boolean {
        const queuedIndex = this.queue.findIndex((candidate) => (
            candidate.commandId === commandId
            && (!executionToken || candidate.job.worker_id === executionToken)
        ));
        if (queuedIndex !== -1) {
            const [queued] = this.queue.splice(queuedIndex, 1);
            queued.reject(new CommandInterruptedError(reason));
            return true;
        }

        const entry = this.workers.find((candidate) => {
            if (candidate.settle?.commandId !== commandId) return false;
            if (!executionToken) return true;
            const queuedToken = this.getExecutionToken(candidate);
            return queuedToken === executionToken;
        });
        if (!entry || entry.exited) return false;

        const abortError = new Error(reason);
        entry.forcedExitError = abortError;
        const termination = entry.worker.terminate();
        // Retire the ownership synchronously so a `done` message racing the
        // asynchronous terminate cannot free this worker or receive a queued
        // replacement command.
        void termination.then(
            () => { forceReleaseSqliteWriteMutexOwner(entry.sqliteWriteMutexOwnerToken); },
            (error) => {
                this.handleWorkerExit(entry, error instanceof Error ? error : new Error(String(error)));
            },
        );
        return true;
    }

    static async abortCommandAndWait(commandId: number, executionToken: string, reason: string): Promise<void> {
        const entry = this.workers.find(worker => worker.settle?.commandId === commandId
            && this.getExecutionToken(worker) === executionToken);
        const exited = entry ? new Promise<void>(resolve => entry.worker.once('exit', () => resolve())) : Promise.resolve();
        this.abortCommand(commandId, executionToken, reason);
        await exited;
    }

    static isWaitingForWriter(commandId: number): boolean {
        return this.workers.some((entry) => entry.settle?.commandId === commandId
            && isSqliteWriteMutexWaiter(entry.sqliteWriteMutexOwnerToken));
    }

    static hasLiveWorkerHeartbeat(commandId: number, maxAgeMs = 60_000, now = Date.now()): boolean {
        return this.workers.some((entry) =>
            !entry.exited
            && !entry.forcedExitError
            && entry.settle?.commandId === commandId
            && (now - entry.lastSeenAt) < maxAgeMs
        );
    }

    static getSnapshot(): CommandWorkerPoolSnapshot {
        return {
            started: this.started,
            queuedJobs: this.queue.length,
            workers: this.workers.map((entry) => ({
                workerId: entry.workerId,
                busy: entry.busy,
                currentCommandId: entry.settle?.commandId ?? null,
                executionToken: this.getExecutionToken(entry),
                lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
                commandStartedAt: entry.commandStartedAt == null
                    ? null
                    : new Date(entry.commandStartedAt).toISOString(),
            })),
        };
    }

    private static getExecutionToken(entry: PoolWorker): string | null {
        return entry.settle?.executionToken ?? null;
    }
}
