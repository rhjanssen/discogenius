import { withSqliteWriteGate } from "../../../database.js";
import type { ApplyCurationCommand } from "../command-bodies.js";
import { CurationService } from "../../music/curation-service.js";
import { UpgraderService } from "../../mediafiles/upgrader.js";
import { getManagedArtists } from "../../music/managed-artists.js";
import { ArtistStatisticsService } from "../../music/artist-statistics-service.js";
import { appEvents, AppEvent } from "../app-events.js";
import { CommandTrigger } from "../command-trigger.js";
import { CommandQueueManager } from "../command-queue-manager.js";
import { CommandNames } from "../command-names.js";
import type { CommandHandler } from "./handler-context.js";
import { clearAcquisitionPlanningRevision } from "../../music/acquisition-planning-control.js";
import { AcquisitionPlanInUseError } from "../../music/acquisition-plan-ownership.js";

export const handleApplyCuration: CommandHandler<"ApplyCuration"> = async (job, ctx) => {
    const baseLabel = "Managed artists";
    ctx.updateCommandDescription(job, {
        progress: 5,
        description: `${baseLabel} - preparing curation`,
    });

    const selectedCurationArtistIds = Array.isArray(job.payload.artistIds)
        ? job.payload.artistIds.map((id: any) => String(id))
        : undefined;
    const artists = getManagedArtists({ artistIds: selectedCurationArtistIds })
        .sort((left, right) => (String(left.id) < String(right.id) ? -1 : 1));
    const curatedThrough = job.payload.curatedThrough ?? "";

    const failures: NonNullable<ApplyCurationCommand["curationFailures"]> = curatedThrough ? [...job.payload.curationFailures ?? []] : [];
    let curated = artists.filter((artist) => String(artist.id) <= curatedThrough).length - failures.length;
    let waiting = 0;
    const pendingStatsArtistIds: string[] = [];

    for (let i = 0; i < artists.length; i++) {
        if (CommandQueueManager.stopRequested(job.id)) {
            throw new Error("Apply curation cancellation requested");
        }
        const artist = artists[i];
        const artistId = String(artist.id);
        const artistName = String((artist as any).name || '').trim();
        if (artistId <= curatedThrough) continue;

        const progress = Math.min(90, 10 + Math.round(((i + 1) / artists.length) * 80));
        ctx.updateCommandDescription(job, {
            progress,
            description: `${baseLabel} - curating ${artistName || 'artist'} (${i + 1}/${artists.length})`,
        });

        try {
            await CurationService.processAll(artistId);
            curated++;
            pendingStatsArtistIds.push(artistId);
            if (pendingStatsArtistIds.length >= 10) {
                await ArtistStatisticsService.refreshAsync(pendingStatsArtistIds.splice(0));
                const checkpoint: Partial<ApplyCurationCommand> = { curatedThrough: artistId, curationFailures: failures };
                await withSqliteWriteGate(() => CommandQueueManager.updateState(job.id, {
                    workerId: job.worker_id ?? undefined, payloadPatch: checkpoint, checkpoint: true,
                }), "curation:checkpoint");
            }
            await ctx.yieldToEventLoop();
        } catch (error: any) {
            if (error instanceof AcquisitionPlanInUseError) {
                waiting++;
                await withSqliteWriteGate(() => CommandQueueManager.push(
                    CommandNames.CurateArtist, { artistId, artistName }, artistId, job.priority ?? 0, job.trigger,
                ), "curation:wait-for-download");
                continue;
            }
            failures.push({ artistId, artistName, error: String(error?.message || error).slice(0, 1000) });
            console.error(`[CommandExecutor] ApplyCuration: failed to curate ${artistName} (${artistId}):`, error?.message);
        }
    }
    if (pendingStatsArtistIds.length > 0) {
        await ArtistStatisticsService.refreshAsync(pendingStatsArtistIds);
    }

    // A scoped curation only rebuilt part of the library, so it must not clear
    // the global provider-priority revision. The next scheduled global pass
    // will still bring every other monitored edition up to date.
    if (failures.length === 0 && !selectedCurationArtistIds && job.payload.providerPriorityRevision) {
        await withSqliteWriteGate(() => clearAcquisitionPlanningRevision(job.payload.providerPriorityRevision!), "curation:planning-revision");
    }

    const summary = `Curated ${curated} artist(s)${waiting > 0 ? `, ${waiting} waiting for a download` : ''}${failures.length > 0 ? `, ${failures.length} error(s)` : ''} (${artists.length} total)`;
    const payloadPatch: Partial<ApplyCurationCommand> = { description: summary, curationFailures: failures, curatedThrough: null };
    await withSqliteWriteGate(() => CommandQueueManager.updateState(job.id, {
        workerId: job.worker_id ?? undefined, payloadPatch,
    }), "curation:outcome");
    ctx.updateCommandDescription(job, { progress: 100, description: summary });
    if (failures.length > 0) throw new Error(`Curation failed for ${failures.length} of ${artists.length} artists: ${failures[0].artistName || failures[0].artistId}: ${failures[0].error}`);
};

/** A scheduled upgrade pass queues at most this many album/track downloads or
 * conversions. No pass, scheduled or manual, runs while missing music still
 * waits to download or a missing-music pass has yet to queue it (missing
 * first), or while this many upgrade downloads still wait. */
const SCHEDULED_UPGRADE_UNIT_BUDGET = 25;
/** A manual pass forces upgrades on, so it gets a cap too: one click must not
 * queue the whole library (13k tracks live on 21 Nov). */
const MANUAL_UPGRADE_UNIT_BUDGET = 100;
const SCHEDULED_UPGRADE_QUEUE_CEILING = 50;
/** A provider-scoped pass is one deliberate re-download of that provider's
 * files (YouTube after a Premium login: ~375 albums live on 5 Dec 2026). */
const PROVIDER_UPGRADE_UNIT_BUDGET = 1000;
/** A curation or missing pass queues its missing albums artist by artist, so
 * the download queue alone does not show the missing music still to come. */
const MISSING_PASS_COMMAND_NAMES = [
    CommandNames.ApplyCuration,
    CommandNames.DownloadMissing,
] as const;

export const handleCheckUpgrades: CommandHandler<"CheckUpgrades"> = async (job, ctx) => {
    ctx.updateCommandDescription(job, {
        progress: 10,
        description: "Tracked files - comparing against quality profile cutoffs",
    });
    const mode = job.payload.mode ?? "manual";
    const provider = job.payload.provider;
    if (provider) {
        const scoped = await UpgraderService.checkUpgrades(true, undefined, {
            maxUnits: PROVIDER_UPGRADE_UNIT_BUDGET,
            provider,
        });
        ctx.updateCommandDescription(job, {
            progress: 100,
            description: `Queued ${scoped.details.length} ${provider} upgrade candidate(s)`,
        });
        return;
    }
    if (CommandQueueManager.countJobsByTypesAndStatuses(MISSING_PASS_COMMAND_NAMES, ["queued", "started"]) > 0) {
        ctx.updateCommandDescription(job, {
            progress: 100,
            description: "Skipped: missing-music pass still running",
        });
        return;
    }
    const pending = UpgraderService.pendingDownloadCounts();
    if (pending.missing > 0 || pending.upgrades >= SCHEDULED_UPGRADE_QUEUE_CEILING) {
        ctx.updateCommandDescription(job, {
            progress: 100,
            description: pending.missing > 0
                ? `Skipped: ${pending.missing} missing downloads still waiting`
                : `Skipped: ${pending.upgrades} upgrade downloads already waiting`,
        });
        return;
    }
    const result = await UpgraderService.checkUpgrades(
        mode === "manual",
        undefined,
        { maxUnits: mode === "scheduled" ? SCHEDULED_UPGRADE_UNIT_BUDGET : MANUAL_UPGRADE_UNIT_BUDGET },
    );
    ctx.updateCommandDescription(job, {
        progress: 100,
        description: `Queued ${result.details.length} upgrade candidate(s)`,
    });
};

export const handleCurateArtist: CommandHandler<"CurateArtist"> = async (job, ctx) => {
    if (CommandQueueManager.stopRequested(job.id)) {
        throw new Error("Curate artist cancellation requested");
    }
    ctx.updateCommandDescription(job, {
        progress: 10,
        description: ctx.formatArtistPhaseDescription(job, "applying release monitoring rules"),
    });
    // Curation only selects slots and acquisition plans. The workflow
    // orchestrator owns any later DownloadMissing command.
    await CurationService.processAll(job.payload.artistId);
    if (CommandQueueManager.stopRequested(job.id)) {
        throw new Error("Curate artist cancellation requested");
    }
    ctx.updateCommandDescription(job, {
        progress: 90,
        description: ctx.formatArtistPhaseDescription(job, "updating artist statistics"),
    });
    await ArtistStatisticsService.refreshAsync([job.payload.artistId]);

    if (job.worker_id && !CommandQueueManager.isExecutionOwner(job.id, job.worker_id)) {
        return;
    }
    appEvents.emit(AppEvent.ARTIST_CURATED, {
        commandId: job.id,
        workerId: job.worker_id ?? undefined,
        artistId: job.payload.artistId,
        artistName: job.payload.artistName,
        workflow: job.payload.workflow,
        monitoringCycle: job.payload.monitoringCycle,
        trigger: job.trigger ?? CommandTrigger.Unspecified,
        priority: job.priority ?? 0,
    });
};
