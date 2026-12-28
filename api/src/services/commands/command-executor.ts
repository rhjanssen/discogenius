import { ArtworkMutationJournal } from "../metadata/artwork-mutation-journal.js";
import { randomUUID } from "node:crypto";

import {CommandModel} from "./command-model.js";
import {
    CATALOG_HYDRATION_COMMAND_NAMES,
    CommandNames,
    NON_DOWNLOAD_COMMAND_NAMES,
    DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
    isCatalogHydrationCommand,
} from "./command-names.js";
import {
    resolveCommandNoProgressTimeoutMs,
    resolveInfrastructureMaxAttempts,
} from "./command-liveness-policy.js";
import {CommandQueueManager} from "./command-queue-manager.js";
import { isSqliteWriteGateContended, withSqliteWriteGate } from "../../database.js";
import { sqliteWritePressure } from "../../database/sqlite-write-mutex.js";
import { CommandManager } from "./command.js";
import { isBackgroundWorkPaused } from "./runtime-control.js";
import { readIntEnv } from "../../utils/env.js";
import { executeCommand } from "./command-context.js";
import { CommandWorkerPool, isPoolShutdownError } from "./worker/command-worker-pool.js";
import { shouldDeferBackgroundMaintenance, shouldDeferCatalogHydration } from "./command-ordering.js";
import { FileMutationJournal } from "../mediafiles/file-mutation-journal.js";
import { hasPendingImportHandoff, importExecutionIsActive } from "./import-admission.js";
import { prepareFileCheckpointResume } from "./command-file-checkpoint.js";
import { commandResumesFromFileCheckpoint, commandWritesLibraryFiles } from "./command-registry.js";

export { formatHealthCheckDescription } from "./scheduler-maintenance-handlers.js";

const POLL_INTERVAL = readIntEnv('DISCOGENIUS_SCHEDULER_POLL_MS', 250, 1);
const BLOCKED_LOG_THROTTLE_MS = readIntEnv('DISCOGENIUS_SCHEDULER_BLOCKED_LOG_THROTTLE_MS', 30_000, 0);
// Five minutes tolerates a long synchronous SQLite/fs call that temporarily
// prevents the worker's timer from firing, while the 30s heartbeat normally
// gives the watchdog much fresher evidence.
const COMMAND_LEASE_MS = readIntEnv('DISCOGENIUS_COMMAND_LEASE_MS', 5 * 60_000, 1_000);
const COMMAND_HEARTBEAT_MS = Math.min(
    readIntEnv('DISCOGENIUS_COMMAND_HEARTBEAT_MS', 30_000, 250),
    Math.max(250, Math.floor(COMMAND_LEASE_MS / 2)),
);
// A positive override is useful for deterministic failure injection. Zero uses
// the conservative command-specific expectations below.
const COMMAND_NO_PROGRESS_MS = readIntEnv('DISCOGENIUS_COMMAND_NO_PROGRESS_MS', 0, 0);
const COMMAND_WATCHDOG_INTERVAL_MS = readIntEnv('DISCOGENIUS_COMMAND_WATCHDOG_INTERVAL_MS', 5_000, 100);
const FILE_RECOVERY_SWEEP_MS = readIntEnv('DISCOGENIUS_FILE_RECOVERY_SWEEP_MS', 60_000, 100);
const COMMAND_MAX_ATTEMPTS = readIntEnv('DISCOGENIUS_COMMAND_MAX_ATTEMPTS', 3, 1);
const COMMAND_RETRY_BASE_MS = readIntEnv('DISCOGENIUS_COMMAND_RETRY_BASE_MS', 1_000, 0);
const COMMAND_RETRY_MAX_MS = readIntEnv('DISCOGENIUS_COMMAND_RETRY_MAX_MS', 60_000, 0);
const SCHEDULER_THREAD_LIMIT = readIntEnv('DISCOGENIUS_SCHEDULER_THREAD_LIMIT', 3, 1);

interface ActiveCommandAttempt {
    workerId: string;
    promise: Promise<void>;
}

export interface CommandWatchdogPassResult {
    requeued: number;
    failed: number;
    stale: number;
}

export interface AvailableCommandSlotsInput {
    paused: boolean;
    executorSlots: number;
    poolActive: boolean;
    poolTotalWorkers: number;
    poolIdleWorkers: number;
    hasPendingImportHandoff: boolean;
    importExecutionActive: boolean;
}

/**
 * Available command-claim slots for non-download commands. Reserves one worker
 * thread when a completed download is waiting to import and no import is
 * currently executing on a live lease, so long-running RefreshArtist/curation
 * bursts cannot occupy every worker indefinitely. Never reserves on a 1-worker
 * pool.
 */
export function computeAvailableCommandSlots(input: AvailableCommandSlotsInput): number {
    if (input.paused) return 0;
    const executorSlots = Math.max(0, input.executorSlots);
    if (!input.poolActive) return executorSlots;
    const importReservation = input.poolTotalWorkers > 1
        && input.hasPendingImportHandoff
        && !input.importExecutionActive
        ? 1
        : 0;
    return Math.max(0, Math.min(executorSlots, input.poolIdleWorkers - importReservation));
}

/**
 * When at least one RefreshArtist is already active, gate starting an
 * additional concurrent RefreshArtist on `!sqliteWritePressure()` so slow-DB
 * hosts auto-serialize to 1 while SSD-DB hosts scale up.
 */
export function shouldDeferConcurrentRefreshArtist(input: {
    candidateName: string;
    activeRefreshArtistCount: number;
    dbWritePressure: boolean;
}): boolean {
    return input.candidateName === CommandNames.RefreshArtist
        && input.activeRefreshArtistCount >= 1
        && input.dbWritePressure;
}

function retryDelayForAttempt(attempt: number, baseMs: number, maxMs: number): number {
    if (baseMs <= 0) return 0;
    return Math.min(maxMs, baseMs * (2 ** Math.max(0, attempt - 1)));
}

/**
 * One deterministic lease/no-progress watchdog pass. Exported so recovery can
 * be verified without starting the executor's perpetual polling loop.
 */
/** True while any started command may own a file mutation intent. A download
 * in its import phase writes library files like ImportDownload. */
/**
 * Settle file mutations nobody owns any more. Recovery used to run only at
 * startup and after a stale library command, but a pending intent also stops
 * every library command from starting. One intent whose owner gave up (for
 * example on SQLITE_BUSY) then parked all imports until a restart.
 * Exported so the deadlock can be verified without the polling loop.
 */
export async function recoverAbandonedFileMutations(): Promise<string[] | null> {
    // Isolated artwork intents do not block library work but are still retried here.
    if ((!FileMutationJournal.hasPending() && !ArtworkMutationJournal.hasPending()) || CommandManager.runningLibraryFileWriter()) return null;
    return FileMutationJournal.recoverPending({ abandonedArtworkOnly: true });
}

export async function recoverStaleNonDownloadCommands(options: {
    now?: Date;
    noProgressMs: number;
    maxAttempts: number;
    retryBaseMs: number;
    retryMaxMs: number;
}): Promise<CommandWatchdogPassResult> {
    if (isSqliteWriteGateContended(options.now?.getTime())) {
        return { requeued: 0, failed: 0, stale: 0 };
    }
    const stale = CommandQueueManager.findStaleExecutionLeases({
        types: NON_DOWNLOAD_COMMAND_NAMES,
        now: options.now,
        noProgressMs: options.noProgressMs > 0 ? options.noProgressMs : undefined,
        resolveNoProgressMs: resolveCommandNoProgressTimeoutMs,
    });
    let requeued = 0;
    let failed = 0;

    for (const command of stale) {
        await CommandWorkerPool.abortCommandAndWait(command.id, command.workerId, `Command watchdog recovered ${command.reason}`);
        if (commandWritesLibraryFiles(CommandManager.getDefinition(command.name))) {
            const errors = await FileMutationJournal.recoverPending();
            if (errors.length) console.error("[CommandExecutor] File recovery requires attention:", errors);
        }
        const reason = `${command.reason}; last heartbeat ${command.heartbeatAt ?? "never"}, last progress ${command.lastProgressAt ?? "never"}`;
        const result = await withSqliteWriteGate(() => commandResumesFromFileCheckpoint(command.name)
            ? CommandQueueManager.requeueFromCheckpoint({
                id: command.id,
                workerId: command.workerId,
                reason,
                now: options.now,
                prepare: () => prepareFileCheckpointResume(command.name, command.id),
            })
            : CommandQueueManager.recoverOwnedCommand({
                id: command.id,
                workerId: command.workerId,
                reason,
                maxAttempts: resolveInfrastructureMaxAttempts(
                    command.name,
                    options.maxAttempts,
                ),
                retryDelayMs: retryDelayForAttempt(
                    command.attempt,
                    options.retryBaseMs,
                    options.retryMaxMs,
                ),
                now: options.now,
            }), "commands:recover-stale");
        if (result.outcome === "not-owner") continue;

        if (result.outcome === "requeued") requeued += 1;
        if (result.outcome === "failed") failed += 1;
        console.warn(
            result.outcome === "requeued"
                ? commandResumesFromFileCheckpoint(command.name)
                    ? `[CommandExecutor] Resumed command #${command.id} from its file checkpoint after ${command.reason}`
                    : `[CommandExecutor] Re-queued command #${command.id} after ${command.reason} (attempt ${command.attempt})`
                : `[CommandExecutor] Poison-failed command #${command.id} after ${command.reason} (attempt ${command.attempt})`,
        );
    }
    return { requeued, failed, stale: stale.length };
}

/**
 * CommandExecutor - executes queued non-download jobs (scans, curation,
 * maintenance). Drains the command queue and runs handlers, up to
 * SCHEDULER_THREAD_LIMIT at a time. (The periodic trigger that *enqueues*
 * scheduled tasks lives in scheduler.ts.)
 *
 * Respects command exclusivity rules:
 * - Per-ref-exclusive commands (e.g. only one RefreshArtist/CurateArtist per artist at a time;
 *   different artists can run concurrently up to SCHEDULER_THREAD_LIMIT)
 * - Type-exclusive commands (only one of that type globally; e.g. RefreshMetadata)
 * - Disk-intensive commands (only one at a time)
 * - Exclusive commands (block everything else)
 *
 * Supports bounded concurrency:
 * Up to SCHEDULER_THREAD_LIMIT non-exclusive jobs may run in parallel.
 */
export class CommandExecutor {
    private static isRunning = false;
    private static blockedLogAt = new Map<string, number>();
    private static lastWatchdogAt = 0;
    private static lastFileRecoverySweepAt = 0;
    private static activeJobs = new Map<number, ActiveCommandAttempt>();

    static async start(): Promise<void> {
        if (this.isRunning) return;
        this.isRunning = true;

        // Recover interrupted non-download jobs after process restart.
        // Journal recovery finishes before any resumed command can touch a file.
        try {
            const fileRecoveryErrors = await FileMutationJournal.recoverPending();
            if (fileRecoveryErrors.length) {
                console.error("[CommandExecutor] File recovery requires attention before resume:", fileRecoveryErrors);
            }
            const recovered = await withSqliteWriteGate(() => CommandQueueManager.recoverInterruptedJobsByTypes({
                types: NON_DOWNLOAD_COMMAND_NAMES,
                reason: "Discogenius process restarted while command was running",
                maxAttempts: COMMAND_MAX_ATTEMPTS,
                resolveMaxAttempts: (name) => resolveInfrastructureMaxAttempts(
                    name,
                    COMMAND_MAX_ATTEMPTS,
                ),
                prepareCheckpoint: (row) => prepareFileCheckpointResume(row.name, row.id),
            }), "commands:restart-recovery");
            if (recovered.requeued > 0 || recovered.failed > 0) {
                console.log(
                    `[CommandExecutor] Restart recovery re-queued ${recovered.requeued} and poison-failed ${recovered.failed} interrupted non-download job(s)`,
                );
            }
            const coalesced = await withSqliteWriteGate(
                () => CommandQueueManager.coalesceQueuedRetagFiles(),
                "commands:coalesce-retag",
            );
            if (coalesced.collapsed > 0) {
                console.log(
                    `[CommandExecutor] Coalesced ${coalesced.collapsed} queued RetagFiles job(s) into ${coalesced.survivors} survivor row(s)`,
                );
            }
            const coalescedEnrich = await withSqliteWriteGate(
                () => CommandQueueManager.coalesceQueuedEnrichImportedFiles(),
                "commands:coalesce-enrich",
            );
            if (coalescedEnrich.collapsed > 0) {
                console.log(
                    `[CommandExecutor] Coalesced ${coalescedEnrich.collapsed} queued EnrichImportedFiles job(s) into ${coalescedEnrich.survivors} survivor row(s)`,
                );
            }
        } catch (error) {
            // A failed recovery must not leave the executor marked running
            // without a polling loop. The in-loop watchdog still reclaims
            // expired leases once workers are up.
            console.error("[CommandExecutor] Restart recovery failed; starting workers anyway:", error);
        }

        // stop() may have run while startup was waiting for another writer.
        if (!this.isRunning) return;
        console.log("🚀 Command executor started");
        void this.loop();
    }

    static stop() {
        this.isRunning = false;
        this.blockedLogAt.clear();
        this.lastWatchdogAt = 0;
        this.lastFileRecoverySweepAt = 0;
        this.activeJobs.clear();
        console.log("🛑 Command executor stopped");
    }

    private static async sleep(ms: number) {
        await new Promise(resolve => setTimeout(resolve, ms));
    }

    private static logBlocked(type: string, reason?: string) {
        const key = `${type}:${reason ?? 'unknown'}`;
        const now = Date.now();
        const last = this.blockedLogAt.get(key) ?? 0;

        if (now - last >= BLOCKED_LOG_THROTTLE_MS) {
            this.blockedLogAt.set(key, now);
            console.log(`[CommandExecutor] Cannot start ${type}: ${reason ?? 'blocked by command rules'}`);
        }
    }

    private static async maybeRecoverStaleJobs() {
        const now = Date.now();
        if (now - this.lastWatchdogAt < COMMAND_WATCHDOG_INTERVAL_MS) {
            return;
        }
        this.lastWatchdogAt = now;

        // Under the process-global gate. Without it these queue writes raced
        // three refresh workers for SQLite's single writer lock and lost:
        // better-sqlite3 is synchronous, so each lost race froze the event loop
        // for a full busy_timeout — measured at a 1.0s median and 5s worst case,
        // which is the server "hanging" under refresh load. Waiting for the gate
        // is a promise, so the loop keeps serving while it waits.
        await recoverStaleNonDownloadCommands({
            noProgressMs: COMMAND_NO_PROGRESS_MS,
            maxAttempts: COMMAND_MAX_ATTEMPTS,
            retryBaseMs: COMMAND_RETRY_BASE_MS,
            retryMaxMs: COMMAND_RETRY_MAX_MS,
        });

        if (now - this.lastFileRecoverySweepAt >= FILE_RECOVERY_SWEEP_MS) {
            this.lastFileRecoverySweepAt = now;
            const errors = await recoverAbandonedFileMutations();
            if (errors?.length) console.error("[CommandExecutor] File recovery requires attention:", errors);
        }
    }

    private static async loop() {
        while (this.isRunning) {
            try {
                await this.maybeRecoverStaleJobs();
                // Try to fill all available slots
                const executorSlots = SCHEDULER_THREAD_LIMIT - this.activeJobs.size;
                // Imports share this pool. Do not claim a durable command until
                // a physical worker is actually available; a claimed command
                // sitting in the pool's safety queue has no worker heartbeat
                // and would look falsely stale during a long import.
                const poolActive = CommandWorkerPool.isActive();
                const poolWorkers = poolActive ? CommandWorkerPool.getSnapshot().workers : [];
                const poolIdleWorkers = poolWorkers.filter((worker) => !worker.busy).length;
                const pendingImportHandoff = poolActive && poolWorkers.length > 1 && hasPendingImportHandoff();
                const slotsAvailable = computeAvailableCommandSlots({
                    paused: isBackgroundWorkPaused(),
                    executorSlots,
                    poolActive,
                    poolTotalWorkers: poolWorkers.length,
                    poolIdleWorkers,
                    hasPendingImportHandoff: pendingImportHandoff,
                    importExecutionActive: pendingImportHandoff && importExecutionIsActive({ liveLeaseOnly: true }),
                });
                if (slotsAvailable > 0) {
                    // Per-type cap keeps the candidate window diverse: a deep
                    // single-type backlog (intake queues hundreds of
                    // RefreshArtist) would otherwise fill all 20 rows, and with
                    // that type concurrency-capped the remaining slots idle
                    // while eligible other-type commands sit just past the
                    // window. THREAD_LIMIT + 2 leaves headroom for candidates
                    // blocked by per-ref exclusivity.
                    const candidates = CommandQueueManager.getTopPendingJobsByTypes(
                        NON_DOWNLOAD_COMMAND_NAMES, 20, SCHEDULER_THREAD_LIMIT + 2);
                    const canStartCache = new Map<number, { canStart: boolean; reason?: string }>();
                    const getCanStart = (job: CommandModel) => {
                        let cached = canStartCache.get(job.id);
                        if (!cached) {
                            cached = CommandManager.canStartCommand(
                                job.name, job.payload, job.ref_id,
                                { excludeRunningTypes: DOWNLOAD_OR_IMPORT_COMMAND_NAMES },
                            );
                            canStartCache.set(job.id, cached);
                        }
                        return cached;
                    };
                    let started = 0;
                    let activeCatalogHydrationCount = CommandQueueManager.listJobsByTypesAndStatuses(
                        CATALOG_HYDRATION_COMMAND_NAMES,
                        ["started"],
                    ).length;
                    let activeRefreshArtistCount = CommandQueueManager.listJobsByTypesAndStatuses(
                        [CommandNames.RefreshArtist],
                        ["started"],
                    ).length;

                    for (const candidate of candidates) {
                        if (started >= slotsAvailable) break;
                        // Skip jobs already being processed
                        if (this.activeJobs.has(candidate.id)) continue;

                        if (shouldDeferConcurrentRefreshArtist({
                            candidateName: candidate.name,
                            activeRefreshArtistCount,
                            dbWritePressure: sqliteWritePressure(),
                        })) {
                            this.logBlocked(
                                candidate.name,
                                "Deferring additional RefreshArtist while SQLite write pressure is elevated",
                            );
                            continue;
                        }

                        const remainingSlotsIncludingThis = slotsAvailable - started;
                        if (shouldDeferCatalogHydration({
                            candidateName: candidate.name,
                            remainingSlotsIncludingThis,
                            pendingNames: candidates
                                .filter((other) => other.id !== candidate.id && !this.activeJobs.has(other.id))
                                .filter((other) => !isCatalogHydrationCommand(other.name) && getCanStart(other).canStart)
                                .map((other) => other.name),
                        })) {
                            this.logBlocked(
                                candidate.name,
                                "Keeping one worker free for queued operator work",
                            );
                            continue;
                        }

                        if (shouldDeferBackgroundMaintenance({
                            candidateName: candidate.name,
                            candidatePriority: candidate.priority,
                            remainingSlotsIncludingThis,
                            activeCatalogHydrationCount,
                            pendingHydrationPriorities: candidates
                                .filter((other) => other.id !== candidate.id && !this.activeJobs.has(other.id))
                                .filter((other) => isCatalogHydrationCommand(other.name) && getCanStart(other).canStart)
                                .map((other) => other.priority),
                        })) {
                            this.logBlocked(
                                candidate.name,
                                "Keeping one worker free for queued catalog hydration",
                            );
                            continue;
                        }

                        const { canStart, reason } = getCanStart(candidate);
                        if (canStart) {
                            await this.startJob(candidate);
                            started++;
                            if (isCatalogHydrationCommand(candidate.name)) {
                                activeCatalogHydrationCount += 1;
                            }
                            if (candidate.name === CommandNames.RefreshArtist) {
                                activeRefreshArtistCount += 1;
                            }
                            canStartCache.clear();
                        } else {
                            this.logBlocked(candidate.name, reason);
                        }
                    }
                }

                await this.sleep(POLL_INTERVAL);
            } catch (error) {
                // Defensive catch: never let loop crash due to unexpected worker error.
                console.error('[CommandExecutor] Worker loop error:', error);
                await this.sleep(POLL_INTERVAL);
            }
        }
    }

    private static async startJob(job: CommandModel) {
        // The claim must still complete before the next candidate is evaluated,
        // so exclusivity (per-ref / type / library-wide) stays race-free — the
        // caller awaits this, and the candidate loop is the only thing claiming.
        //
        // It runs under the process-global write gate. This is the write the
        // profiler caught blocking the event loop hardest (a 1.0s median wait,
        // 5s worst case) because it competed with three refresh workers for
        // SQLite's single writer lock and had a deliberately short busy timeout.
        // Inside the gate there is exactly one writer, so the wait is a promise
        // rather than a frozen server.
        const workerId = `command-attempt:${process.pid}:${job.id}:${randomUUID()}`;
        const claimedJob = await withSqliteWriteGate(() => {
            // An import may reserve disk access, or the operator may pause, while
            // this scheduler awaits writer admission. Recheck inside the same
            // critical section.
            if (isBackgroundWorkPaused() || !CommandManager.canStartCommand(job.name, job.payload, job.ref_id, {
                excludeRunningTypes: DOWNLOAD_OR_IMPORT_COMMAND_NAMES,
            }).canStart) return null;
            return CommandQueueManager.claimForExecution(job.id, workerId, COMMAND_LEASE_MS);
        }, "commands:claim");
        if (!claimedJob) {
            return;
        }
        // Catch every command failure, log it, and move on — a failed command
        // must never take down the executor. Here that means the job promise
        // must never reject unhandled (an escaped rejection aborts the whole
        // Node process).
        const promise = this.processJob(claimedJob)
            .catch(async (error: unknown) => {
                if (isPoolShutdownError(error)) {
                    // Deploy/restart interruption, not a failure: leave the row
                    // 'started' so boot recovery re-queues it immediately.
                    console.log(`[CommandExecutor] Command #${claimedJob.id} (${claimedJob.name}) interrupted by shutdown; will re-queue on next start`);
                    return;
                }
                const message = error instanceof Error ? error.message : String(error);
                console.error(`[CommandExecutor] Command #${claimedJob.id} (${claimedJob.name}) worker interrupted:`, message);
                try {
                    if (commandWritesLibraryFiles(CommandManager.getDefinition(claimedJob.name))) {
                        const errors = await FileMutationJournal.recoverPending();
                        if (errors.length) console.error("[CommandExecutor] File recovery requires attention:", errors);
                    }
                    const reason = `worker stopped: ${message}`;
                    const recovered = await withSqliteWriteGate(
                        () => commandResumesFromFileCheckpoint(claimedJob.name)
                            ? CommandQueueManager.requeueFromCheckpoint({
                                id: claimedJob.id,
                                workerId,
                                reason,
                                prepare: () => prepareFileCheckpointResume(claimedJob.name, claimedJob.id),
                            })
                            : CommandQueueManager.recoverOwnedCommand({
                                id: claimedJob.id,
                                workerId,
                                reason,
                                maxAttempts: resolveInfrastructureMaxAttempts(
                                    claimedJob.name,
                                    COMMAND_MAX_ATTEMPTS,
                                ),
                                retryDelayMs: retryDelayForAttempt(
                                    claimedJob.attempt,
                                    COMMAND_RETRY_BASE_MS,
                                    COMMAND_RETRY_MAX_MS,
                                ),
                            }),
                     "command:executor");
                    if (recovered.outcome === "requeued") {
                        console.warn(commandResumesFromFileCheckpoint(claimedJob.name)
                            ? `[CommandExecutor] Resumed command #${claimedJob.id} from its file checkpoint after worker interruption`
                            : `[CommandExecutor] Re-queued command #${claimedJob.id} after worker interruption`);
                    } else if (recovered.outcome === "failed") {
                        console.error(`[CommandExecutor] Command #${claimedJob.id} exhausted ${recovered.attempt} infrastructure attempt(s)`);
                    }
                } catch (persistError) {
                    console.error(
                        `[CommandExecutor] Could not persist recovery for command #${claimedJob.id}; it stays 'started' and is recovered on restart:`,
                        persistError,
                    );
                }
            })
            .finally(() => {
                const active = this.activeJobs.get(claimedJob.id);
                if (active?.workerId === workerId) {
                    this.activeJobs.delete(claimedJob.id);
                }
            });
        this.activeJobs.set(claimedJob.id, { workerId, promise });
    }

    /**
     * Run a command's full lifecycle. In the live app the worker pool is running,
     * so the command executes on a real OS thread (worker_threads) — the direct
     * off-thread CommandExecutor — and *all* of its
     * command-table writes after the atomic main-thread claim
     * (heartbeat/complete/fail/next-pass) happen on the worker's connection,
     * never blocking the main HTTP+SSE loop. When the pool isn't
     * running (unit tests calling processJob directly), the lifecycle runs inline
     * on the main thread via the same executeCommand path.
     */
    private static async processJob(job: CommandModel) {
        if (CommandWorkerPool.isActive()) {
            await CommandWorkerPool.run(job, {
                leaseMs: COMMAND_LEASE_MS,
                heartbeatMs: COMMAND_HEARTBEAT_MS,
            });
        } else {
            await executeCommand(job);
        }
    }
}
