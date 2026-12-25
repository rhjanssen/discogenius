import { CommandTrigger } from "../commands/command-trigger.js";
import {
    appEvents,
    AppEvent,
    type ArtistCuratedEventPayload,
    type ArtistScannedEventPayload,
} from "../commands/app-events.js";
import {CommandNames} from "../commands/command-names.js";
import {CommandQueueManager} from "../commands/command-queue-manager.js";
import { nextArtistWorkflowPriority } from "./artist-workflow.js";
import { withSqliteWriteGate } from "../../database.js";
import { queueDownloadMissingPass } from "../commands/scheduler.js";

/** Without the gate, a worker that is writing makes this throw and the next step of the chain is lost. */
function enqueue(work: () => unknown): void {
    void withSqliteWriteGate(work, "listener:curation").catch((error) => {
        console.error("[Listeners] Could not queue the next artist step:", error);
    });
}

export function initCurationListeners() {
    console.log("[Listeners] Initializing curation event listeners");

    // Trigger missing search/curation after disk scan is complete
    appEvents.on(AppEvent.ARTIST_SCANNED, (payload: ArtistScannedEventPayload | undefined) => {
        if (!payload || payload.handledInline) {
            return;
        }
        if (
            payload.commandId != null
            && payload.workerId
            && !CommandQueueManager.isExecutionOwner(payload.commandId, payload.workerId)
        ) {
            console.warn(`[Listeners] Ignoring stale scan completion from command #${payload.commandId}`);
            return;
        }

        if (payload?.skipCuration) {
            console.log(`[Listeners] Artist ${payload.artistId} disk scan completed, skipping CurateArtist`);
            return;
        }

        console.log(`[Listeners] Artist ${payload.artistId} disk scan completed, queuing CurateArtist`);
        enqueue(() => CommandQueueManager.push(
            CommandNames.CurateArtist,
            {
                artistId: payload.artistId,
                artistName: payload.artistName,
                workflow: payload.workflow === "curation" || payload.workflow === "monitoring-intake" ? payload.workflow : undefined,
                monitoringCycle: payload.monitoringCycle,
            },
            payload.artistId,
            nextArtistWorkflowPriority(payload.priority),
            payload.trigger ?? CommandTrigger.Unspecified
        ));
    });

    // Monitored artist intake is a scoped workflow, so its completion queues a
    // scoped wanted check. Full monitoring has one app-wide terminal pass in the
    // scheduler and must not fan out duplicate per-artist DownloadMissing jobs.
    appEvents.on(AppEvent.ARTIST_CURATED, (payload: ArtistCuratedEventPayload | undefined) => {
        if (!payload || payload.handledInline || payload.workflow !== "monitoring-intake") return;
        if (
            payload.commandId != null
            && payload.workerId
            && !CommandQueueManager.isExecutionOwner(payload.commandId, payload.workerId)
        ) {
            console.warn(`[Listeners] Ignoring stale curation completion from command #${payload.commandId}`);
            return;
        }

        enqueue(() => queueDownloadMissingPass({
            artistIds: [String(payload.artistId)],
            trigger: payload.trigger ?? CommandTrigger.Unspecified,
            priority: nextArtistWorkflowPriority(payload.priority),
            // This artist was just curated with the current provider order.
            // A pending global revision still belongs to the other artists and
            // must not make this intake repeat the same curation step.
            skipStalePlanningCheck: true,
        }));
    });

    // You can add more decoupled listeners here, e.g. for AlbumImported.
}
