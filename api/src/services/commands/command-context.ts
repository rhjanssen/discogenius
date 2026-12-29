import { isSqliteBusyError, withSqliteWriteGate } from "../../database.js";
import {CommandQueueManager, type CommandModel} from "./command-queue-manager.js";
import { yieldToEventLoop } from "../../utils/concurrent.js";
import { commandHandlers } from "./handlers/registry.js";
import type { CommandHandler, CommandHandlerContext } from "./handlers/handler-context.js";
import { isInfrastructureRetrySafe } from "./command-liveness-policy.js";
import { queueNextMonitoringPass } from "./scheduler.js";
import { normalizeUnclassifiedRemoteError } from "../../utils/remote-operation-error.js";
import { CommandContinuation } from "./command-continuation.js";
import { isBackgroundWorkPaused } from "./runtime-control.js";
import { AcquisitionPlanInUseError } from "../music/acquisition-plan-ownership.js";
import { withDiskAdmissionCommand } from "./disk-admission.js";

const SQLITE_BUSY_RETRY_MS = 5_000;

/**
 * Shared command-execution helpers.
 *
 * Both execution paths use these identical semantics:
 *  - the inline `CommandExecutor` (single event loop), and
 *  - the off-thread `command-worker-entry` (real OS thread via worker_threads).
 *
 * They only depend on `CommandQueueManager` (DB + event emit) and `setImmediate`,
 * so they are safe to run on a worker thread — which is the whole point of
 * keeping them out of the `CommandExecutor` class. See
 * `CommandExecutor` / `CommandWorkerPool`.
 */

export function updateCommandDescription(
    job: CommandModel,
    options: { progress?: number; description?: string },
): void {
    CommandQueueManager.updateProgressMessage(job.id, {
        progress: options.progress,
        description: options.description,
        workerId: job.worker_id ?? undefined,
    });
}

export function resolveArtistLabel(job: CommandModel): string {
    const payloadArtist = String(job.payload?.artistName || "").trim();
    if (payloadArtist && payloadArtist.toLowerCase() !== 'unknown artist') {
        return payloadArtist;
    }

    const workflow = String(job.payload?.workflow || "").trim();
    switch (workflow) {
        case 'monitoring-intake':
            return '';
        case 'refresh-scan':
            return '';
        case 'metadata-refresh':
            return 'artist metadata';
        case 'library-scan':
            return 'library folders';
        default:
            return '';
    }
}

export function formatArtistPhaseDescription(job: CommandModel, phase: string, fallback = 'Artist'): string {
    const subject = resolveArtistLabel(job) || fallback;
    return `${subject} · ${phase}`;
}

export function formatWorkflowCommandLabel(job: CommandModel, fallback: string): string {
    const workflow = String(job.payload?.workflow || '').trim();
    const subject = resolveArtistLabel(job) || fallback;

    switch (workflow) {
        case 'monitoring-intake':
            return `Monitoring ${subject}`;
        case 'refresh-scan':
            return `Refreshing ${subject}`;
        case 'metadata-refresh':
            return `Refreshing metadata for ${subject}`;
        case 'library-scan':
            return `Scanning ${subject}`;
        case 'curation':
            return `Curating ${subject}`;
        default:
            return subject;
    }
}

/** Build the per-command handler context (progress helpers + cooperative yield). */
export function buildHandlerContext(): CommandHandlerContext {
    return {
        updateCommandDescription: (job, options) => updateCommandDescription(job, options),
        formatArtistPhaseDescription: (job, phase, fallback) => formatArtistPhaseDescription(job, phase, fallback),
        formatWorkflowCommandLabel: (job, fallback) => formatWorkflowCommandLabel(job, fallback),
        resolveArtistLabel: (job) => resolveArtistLabel(job),
        yieldToEventLoop,
    };
}

/**
 * Execute a claimed command's lifecycle — run handler → complete/fail → queue
 * the next monitoring pass — entirely on the calling thread's DB connection.
 *
 * Running complete/fail/next-pass here (rather than on the main thread) is what
 * keeps the main event loop free under a scan backlog: those writes happen on
 * worker connections, so a contended write never blocks the HTTP/SSE loop. The
 * synchronous *claim* (markProcessing) stays on the main `CommandExecutor` so
 * exclusivity (canStartCommand reads `status='started'`) is race-free; this
 * function assumes the command is already claimed. In the live app it runs on a
 * worker thread (`command-worker-entry`); in unit tests (no worker pool) it runs
 * inline on the main thread.
 *
 * Never throws — handler failures are caught and persisted via `fail`,
 * except SQLITE_BUSY on retry-safe commands, which is re-queued.
 */
export async function persistCommandOutcome(
    job: CommandModel,
    handlerError: unknown,
): Promise<"completed" | "failed" | "requeued" | "cancelled" | false> {
    if (CommandQueueManager.get(job.id)?.payload.cancelRequested === true) {
        const cancelled = await withSqliteWriteGate(() => CommandQueueManager.cancel(job.id, job.worker_id ?? undefined), "command:context");
        return cancelled ? "cancelled" : false;
    }
    if (handlerError instanceof CommandContinuation && job.worker_id) {
        const continued = await withSqliteWriteGate(() => CommandQueueManager.continueOwnedCommand(
            job.id, job.worker_id!, handlerError.payloadPatch,
        ), "command:context");
        return continued ? "requeued" : false;
    }
    if (handlerError && job.worker_id && isBackgroundWorkPaused()) {
        const paused = await withSqliteWriteGate(() => CommandQueueManager.pauseOwnedCommand(job.id, job.worker_id!), "command:context");
        return paused ? "requeued" : false;
    }
    if (handlerError instanceof AcquisitionPlanInUseError && job.worker_id && isInfrastructureRetrySafe(job.name)) {
        const deferred = await withSqliteWriteGate(() => CommandQueueManager.continueOwnedCommand(
            job.id, job.worker_id!, {},
            { blockedReason: handlerError.message, progressPhase: "waiting for download or import", retryDelayMs: 60_000 },
        ), "command:context");
        return deferred ? "requeued" : false;
    }
    if (!handlerError) {
        const completed = await withSqliteWriteGate(
            () => CommandQueueManager.complete(job.id, job.worker_id ?? undefined),
         "command:context");
        if (completed) {
            console.log(`[Queue] Command #${job.id} completed`);
            return "completed";
        }
        return false;
    }

    const classified = normalizeUnclassifiedRemoteError(handlerError);
    const message = classified?.message
        ?? (handlerError instanceof Error ? handlerError.message : "Unknown command error");

    // The write gate is held by other work for seconds at a time on a large
    // library. Waiting for it is not a failed attempt, so it never poisons.
    if (isSqliteBusyError(handlerError) && job.worker_id && isInfrastructureRetrySafe(job.name)) {
        const deferred = await withSqliteWriteGate(() => CommandQueueManager.continueOwnedCommand(
            job.id, job.worker_id!, {},
            { blockedReason: `sqlite busy: ${message}`, progressPhase: "waiting for database", retryDelayMs: SQLITE_BUSY_RETRY_MS },
        ), "command:context");
        if (deferred) console.warn(`[Queue] Command #${job.id} waits for the database after SQLITE_BUSY`);
        return deferred ? "requeued" : false;
    }

    const failed = await withSqliteWriteGate(
        () => CommandQueueManager.fail(job.id, message, job.worker_id ?? undefined),
     "command:context");
    return failed ? "failed" : false;
}

export async function executeCommand(job: CommandModel): Promise<void> {
    console.log(`[Queue] Processing Command #${job.id}: ${job.name}`);
    let handlerError: unknown = null;
    try {
        const handler = (commandHandlers as Partial<Record<string, CommandHandler>>)[job.name];
        if (handler) {
            await withDiskAdmissionCommand(job.id, () => handler(job, buildHandlerContext()));
        } else {
            console.warn(`CommandExecutor picked up unhandled command: ${job.name}`);
        }
    } catch (error) {
        handlerError = error;
    }

    // Persist the outcome with an async busy-retry that yields this thread's
    // loop between attempts. This must never throw past here: under heavy write
    // load the complete/fail UPDATE itself can hit SQLITE_BUSY, and an escaped
    // error here previously rode the worker bridge back to the main thread as an
    // unhandled rejection and aborted the whole process. If the write still
    // fails after retries, the row stays 'started' and is recovered as an
    // interrupted job on the next executor start.
    let outcome: "completed" | "failed" | "requeued" | "cancelled" | false = false;
    try {
        outcome = await persistCommandOutcome(job, handlerError);
    } catch (persistError) {
        console.error(`[Queue] Could not persist outcome for command #${job.id} (${job.name}):`, persistError);
    }
    if (handlerError instanceof AcquisitionPlanInUseError && outcome === "requeued") {
        console.warn(`[Queue] Deferred command #${job.id}: ${handlerError.message}`);
    } else if (handlerError && outcome === "requeued" && isBackgroundWorkPaused()) {
        console.log(`[Queue] Command #${job.id} waits until background tasks are resumed`);
    } else if (handlerError && !(handlerError instanceof CommandContinuation)) {
        console.error(`[Queue] Command #${job.id} failed:`, handlerError);
    }

    if (outcome === "completed" || outcome === "failed") {
        try {
            await withSqliteWriteGate(() => queueNextMonitoringPass(job), "command:context");
        } catch (chainError) {
            console.error(`[Queue] Failed to queue next monitoring pass after command #${job.id}:`, chainError);
        }
    } else if (job.worker_id && outcome === false) {
        console.warn(
            `[Queue] Ignoring stale outcome/chaining for command #${job.id}; execution ownership changed`,
        );
    }
}
