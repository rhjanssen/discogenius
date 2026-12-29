import { withSqliteWriteGate } from "../../database.js";
import { commandStopsAtSafePoint } from "./command-registry.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import { CommandWorkerPool } from "./worker/command-worker-pool.js";
import { DOWNLOAD_OR_IMPORT_COMMAND_NAMES, NON_DOWNLOAD_COMMAND_NAMES } from "./command-names.js";
import { setBackgroundWorkPaused } from "./runtime-control.js";

/** Hold back everything but downloads and imports. A running command goes back
 * in the queue and continues, or starts again, after `resumeBackgroundWork`. */
export async function pauseBackgroundWork(): Promise<void> {
    await withSqliteWriteGate(() => setBackgroundWorkPaused(true), "commands:pause");
    const running = CommandQueueManager.listJobsByTypesAndStatuses(NON_DOWNLOAD_COMMAND_NAMES, ["started"]);
    for (const job of running) {
        if (!job.worker_id || commandStopsAtSafePoint(job.name)) continue;
        const paused = await withSqliteWriteGate(() => CommandQueueManager.pauseOwnedCommand(job.id, job.worker_id!), "commands:pause");
        if (paused) await CommandWorkerPool.abortCommandAndWait(job.id, job.worker_id, "Background tasks paused");
    }
}

export async function resumeBackgroundWork(): Promise<void> {
    await withSqliteWriteGate(() => setBackgroundWorkPaused(false), "commands:resume");
}

/** Keep the command's resource reservation until its worker has exited. A
 * cancelled database row alone does not prove the filesystem writer stopped. */
export async function cancelNonDownloadCommand(commandId: number): Promise<boolean> {
    const job = CommandQueueManager.get(commandId);
    if (!job) return false;
    if (job.status !== "started" && job.status !== "queued") return false;
    if ((DOWNLOAD_OR_IMPORT_COMMAND_NAMES as readonly string[]).includes(job.name)) {
        throw new Error("Downloads must be cancelled through the download processor");
    }
    if (job.status === "started") {
        if (commandStopsAtSafePoint(job.name)) {
            return withSqliteWriteGate(() => Boolean(CommandQueueManager.updateState(commandId, {
                workerId: job.worker_id ?? undefined,
                payloadPatch: { cancelRequested: true, description: "Cancellation requested" },
            })), "commands:request-cancel");
        }
        if (job.worker_id) {
            await CommandWorkerPool.abortCommandAndWait(commandId, job.worker_id, "Command cancelled by user");
        }
    }
    return withSqliteWriteGate(() => {
        const current = CommandQueueManager.get(commandId);
        if (current?.status === "started" && current.worker_id !== job.worker_id) {
            throw new Error("Command started a new work unit while cancellation was waiting; retry cancellation");
        }
        CommandQueueManager.cancel(commandId);
        return true;
    }, "commands:cancel");
}
