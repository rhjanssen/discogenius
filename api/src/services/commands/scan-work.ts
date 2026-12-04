import { withSqliteWriteGate } from "../../database.js";
import { scanConfigRevision } from "./scan-config-revision.js";
import type { DiscoveryResult, ScanResult } from "../mediafiles/library-scan.js";
import type { CommandModelOf } from "./command-model.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import { CommandContinuation } from "./command-continuation.js";
import { addPhaseTimings, PhaseTimer } from "./phase-timer.js";

const counters = ["artists", "orphansRemoved", "filesIndexed", "filesUpdated", "downloadFlagsReset", "unmappedOrphans"] as const;

/** Reconciliation is idempotent within an artist. Settle its counts before
 * releasing admission. Optional new-artist discovery settles once before the
 * shared root inventory, rather than selecting a different scan execution path. */
export async function runScanWorkUnit(
    job: CommandModelOf<"RescanFolders">,
    resolveIds: () => string[],
    scanArtist: (id: string, cursor: number, total: number) => Promise<ScanResult>,
    cleanup: ((timer: PhaseTimer) => Promise<number>) | null,
    discover?: () => Promise<DiscoveryResult>,
): Promise<ScanResult> {
    const owner = job.worker_id;
    if (!owner || !CommandQueueManager.isExecutionOwner(job.id, owner)) throw new Error("Scan execution ownership changed");
    const configRevision = scanConfigRevision();
    let plan = job.payload.scanWork;
    const persist = async () => withSqliteWriteGate(() => {
        if (!CommandQueueManager.updateState(job.id, { workerId: owner, payloadPatch: { scanWork: plan } })) {
            throw new Error("Scan execution ownership changed");
        }
    }, "scan:checkpoint");
    if (!plan) {
        plan = { version: 1, configRevision, artistIds: [...new Set(resolveIds())], cursor: 0,
            result: { artists: 0, orphansRemoved: 0, filesIndexed: 0, filesUpdated: 0, downloadFlagsReset: 0, unmappedOrphans: 0 },
            cleanupDone: false, phaseTimings: {} };
        await persist();
    }
    if (plan.version !== 1 || !Array.isArray(plan.artistIds) || plan.artistIds.some(id => typeof id !== "string" || !id.trim())
        || new Set(plan.artistIds).size !== plan.artistIds.length
        || !Number.isSafeInteger(plan.cursor) || plan.cursor < 0 || plan.cursor > plan.artistIds.length
        || typeof plan.cleanupDone !== "boolean" || !plan.result
        || counters.some(key => !Number.isSafeInteger(plan.result[key]) || plan.result[key] < 0)
        || plan.result.artists !== plan.cursor || (plan.cleanupDone && plan.cursor !== plan.artistIds.length)) {
        throw new Error("Invalid scan checkpoint");
    }
    if (plan.configRevision !== configRevision) throw new Error("Scan settings changed. Start a new scan with the current settings.");
    if (CommandQueueManager.get(job.id)?.payload.cancelRequested) throw new Error("Scan cancellation requested");
    if (plan.cursor < plan.artistIds.length) {
        const result = await scanArtist(plan.artistIds[plan.cursor], plan.cursor, plan.artistIds.length);
        if (result.artists !== 1 || counters.some(key => !Number.isSafeInteger(result[key]) || result[key] < 0)) {
            throw new Error("Invalid artist scan result");
        }
        for (const key of counters) plan.result[key] += result[key];
        plan.phaseTimings = addPhaseTimings(plan.phaseTimings ?? {}, result.phaseTimings);
        plan.cursor++;
        await persist();
        if (plan.cursor < plan.artistIds.length || cleanup) throw new CommandContinuation({});
    }
    if (discover && !plan.discovery) {
        const timer = new PhaseTimer();
        plan.discovery = await timer.time("discoveryMs", discover);
        plan.phaseTimings = addPhaseTimings(plan.phaseTimings ?? {}, timer.finish());
        await persist();
        throw new CommandContinuation({});
    }
    if (!plan.cleanupDone) {
        if (cleanup) {
            const timer = new PhaseTimer();
            try {
                plan.result.unmappedOrphans += await cleanup(timer);
            } catch (error) {
                // Root inventory continues in bounded slices; keep each slice's time.
                if (error instanceof CommandContinuation) {
                    plan.phaseTimings = addPhaseTimings(plan.phaseTimings ?? {}, timer.finish());
                    await persist();
                }
                throw error;
            }
            plan.phaseTimings = addPhaseTimings(plan.phaseTimings ?? {}, timer.finish());
        }
        plan.cleanupDone = true;
        await persist();
    }
    return { ...plan.result, phaseTimings: plan.phaseTimings, ...(plan.discovery ? { discovery: plan.discovery } : {}) };
}
