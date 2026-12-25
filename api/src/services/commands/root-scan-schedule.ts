import { getRuntimeControl, setRuntimeControl } from "./runtime-control.js";
import type { CommandModel } from "./command-model.js";
import { parseScheduledTaskTime } from "../config/schedule-policy.js";

const completionKey = "root_scan_last_completed_at";

/** Called inside the command-completion transaction. Scoped scans do not
 * satisfy the whole-library inventory schedule. History can then be pruned
 * without losing the completion timestamp. */
export function recordRootScanCompletion(job: CommandModel): void {
    if (job.name !== "RescanFolders" || job.status !== "completed" || !job.completed_at
        || job.payload.artistId || (job.payload.artistIds?.length ?? 0) > 0) return;
    setRuntimeControl(completionKey, job.completed_at);
}

export function rootScanScheduleAnchor(lastQueuedAt: string | null): string | null {
    const row = getRuntimeControl(completionKey);
    const completed = parseScheduledTaskTime(row?.value ?? null);
    const queued = parseScheduledTaskTime(lastQueuedAt);
    return completed !== null && (queued === null || completed > queued) ? row!.value : lastQueuedAt;
}
