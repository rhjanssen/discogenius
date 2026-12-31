import { db, withSqliteWriteGate } from "../../database.js";
import { CommandContinuation } from "./command-continuation.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import type { CommandBodyCommon } from "./command-bodies.js";
import type { CommandModel } from "./command-model.js";
import type { CommandHandlerContext } from "./handlers/handler-context.js";

type LibraryMaintenanceCheckpoint = NonNullable<CommandBodyCommon["libraryMaintenance"]>;

export type LibraryMaintenanceStep = { checked: number; changed: number; failed?: number };

export type LibraryMaintenanceStepProgress = {
  cursor: number;
  total: number;
};

/** Artists that own at least one library file. Order is stable across resumes. */
export function listLibraryArtistIds(): string[] {
  return db.prepare(`
    SELECT DISTINCT CAST(artist_metadata_id AS TEXT)
    FROM TrackFiles
    WHERE artist_metadata_id IS NOT NULL
    ORDER BY artist_metadata_id
  `).pluck().all() as string[];
}

function assertCheckpoint({ version, artistIds, cursor }: LibraryMaintenanceCheckpoint): void {
  if (version !== 1 || !Array.isArray(artistIds) || !Number.isSafeInteger(cursor) || cursor < 0 || cursor > artistIds.length) {
    throw new Error("Invalid library maintenance checkpoint");
  }
}

/**
 * One artist per queue turn, the same way a library scan releases the worker
 * between artists.
 */
export async function runLibraryFileMaintenance(
  job: CommandModel,
  ctx: CommandHandlerContext,
  options: {
    title: string;
    listArtists: () => string[];
    step: (artistId: string, progress: LibraryMaintenanceStepProgress) => Promise<LibraryMaintenanceStep>;
  },
): Promise<void> {
  const owner = job.worker_id;
  if (!owner || !CommandQueueManager.isExecutionOwner(job.id, owner)) {
    throw new Error("Library maintenance execution ownership changed");
  }
  let plan = job.payload.libraryMaintenance;
  const persist = async () => withSqliteWriteGate(() => {
    if (!CommandQueueManager.updateState(job.id, { workerId: owner, payloadPatch: { libraryMaintenance: plan } })) {
      throw new Error("Library maintenance execution ownership changed");
    }
  }, "library-maintenance:checkpoint");

  if (plan) {
    assertCheckpoint(plan);
  } else {
    plan = { version: 1, artistIds: [...new Set(options.listArtists())], cursor: 0, checked: 0, changed: 0 };
    await persist();
  }

  if (CommandQueueManager.stopRequested(job.id)) {
    throw new Error("Library maintenance cancellation requested");
  }

  const total = plan.artistIds.length;
  if (plan.cursor < total) {
    ctx.updateCommandDescription(job, {
      progress: Math.max(1, Math.min(99, Math.round((plan.cursor / total) * 100))),
      description: `${options.title}: artist ${plan.cursor + 1} of ${total}`,
    });
    const step = await options.step(plan.artistIds[plan.cursor], { cursor: plan.cursor, total });
    plan.checked += step.checked;
    plan.changed += step.changed;
    plan.failed = (plan.failed ?? 0) + (step.failed ?? 0);
    plan.cursor += 1;
    await persist();
    await ctx.yieldToEventLoop();
    if (plan.cursor < total) throw new CommandContinuation({});
  }

  if (plan.failed) throw new Error(`${options.title} incomplete: ${plan.failed} files failed`);
  ctx.updateCommandDescription(job, {
    progress: 100,
    description: `${options.title} finished: ${plan.changed} of ${plan.checked} files changed, ${total} artists`,
  });
}
