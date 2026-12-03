import { db, withSqliteWriteGate } from "../../database.js";
import { CommandContinuation } from "./command-continuation.js";
import { CommandQueueManager } from "./command-queue-manager.js";
import type { CommandBodyCommon } from "./command-bodies.js";
import type { CommandModel, CommandModelOf } from "./command-model.js";
import type { CommandHandlerContext } from "./handlers/handler-context.js";
import type { CommandName } from "./command-names.js";

export type LibraryMaintenanceKind = "rename" | "retag";
export type LibraryMaintenanceMode = "preview" | "apply";

export type LibraryMaintenanceCheckpoint = NonNullable<CommandBodyCommon["libraryMaintenance"]>;

export type LibraryMaintenanceStep = {
  checked: number;
  actionable: number;
  collisions: number;
  sample: Array<{ artistId: string; from: string; to: string }>;
};

export type LibraryMaintenanceStepProgress = {
  cursor: number;
  total: number;
};

const SAMPLE_LIMIT = 8;

/** Artists that own at least one library file. Order is stable across resumes. */
export function listLibraryArtistIds(): string[] {
  const rows = db.prepare(`
    SELECT DISTINCT CAST(artist_metadata_id AS TEXT) AS id
    FROM TrackFiles
    WHERE artist_metadata_id IS NOT NULL
    ORDER BY artist_metadata_id
  `).all() as Array<{ id: string }>;
  return rows.map((row) => row.id).filter((id) => id.trim().length > 0);
}

function assertCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid library maintenance ${label}`);
  }
}

function assertCheckpoint(
  plan: LibraryMaintenanceCheckpoint,
  kind: LibraryMaintenanceKind,
  mode: LibraryMaintenanceMode,
): void {
  if (plan.version !== 1 || plan.kind !== kind || plan.mode !== mode) {
    throw new Error("Invalid library maintenance checkpoint");
  }
  if (!Array.isArray(plan.artistIds) || new Set(plan.artistIds).size !== plan.artistIds.length
    || plan.artistIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error("Invalid library maintenance checkpoint");
  }
  if (!Number.isSafeInteger(plan.cursor) || plan.cursor < 0 || plan.cursor > plan.artistIds.length) {
    throw new Error("Invalid library maintenance checkpoint");
  }
  assertCount(plan.checked, "checked");
  assertCount(plan.actionable, "actionable");
  assertCount(plan.collisions, "collisions");
  if (!Array.isArray(plan.sample) || plan.sample.length > SAMPLE_LIMIT
    || plan.sample.some((item) => typeof item?.artistId !== "string" || typeof item.from !== "string" || typeof item.to !== "string")) {
    throw new Error("Invalid library maintenance checkpoint");
  }
}

/**
 * One artist per queue turn, the same way a library scan releases the worker
 * between artists. Lidarr's rename preview is one artist; a whole-library
 * pass here is that preview repeated on the command queue.
 */
export async function runLibraryFileMaintenance(
  job: CommandModel,
  ctx: CommandHandlerContext,
  options: {
    kind: LibraryMaintenanceKind;
    mode: LibraryMaintenanceMode;
    listArtists: () => string[];
    step: (artistId: string, progress: LibraryMaintenanceStepProgress) => Promise<LibraryMaintenanceStep>;
    onStart?: () => void;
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

  if (!plan) {
    options.onStart?.();
    const artistIds = [...new Set(options.listArtists().map((id) => String(id).trim()).filter(Boolean))];
    plan = {
      version: 1,
      kind: options.kind,
      mode: options.mode,
      artistIds,
      cursor: 0,
      checked: 0,
      actionable: 0,
      collisions: 0,
      sample: [],
    };
    await persist();
  } else {
    assertCheckpoint(plan, options.kind, options.mode);
  }

  if (CommandQueueManager.get(job.id)?.payload.cancelRequested) {
    throw new Error("Library maintenance cancellation requested");
  }

  const verb = options.kind === "rename" ? "Rename" : "Retag";
  const phase = options.mode === "preview" ? "preview" : "apply";
  const total = plan.artistIds.length;
  if (plan.cursor < total) {
    const artistId = plan.artistIds[plan.cursor];
    ctx.updateCommandDescription(job, {
      progress: Math.max(1, Math.min(99, Math.round((plan.cursor / total) * 100))),
      description: `${verb} library ${phase} ${plan.cursor + 1}/${total}`,
    });
    const step = await options.step(artistId, { cursor: plan.cursor, total });
    assertCount(step.checked, "checked");
    assertCount(step.actionable, "actionable");
    assertCount(step.collisions, "collisions");
    plan.checked += step.checked;
    plan.actionable += step.actionable;
    plan.collisions += step.collisions;
    for (const item of step.sample) {
      if (plan.sample.length >= SAMPLE_LIMIT) break;
      if (typeof item?.artistId !== "string" || typeof item.from !== "string" || typeof item.to !== "string") {
        throw new Error("Invalid library maintenance sample");
      }
      plan.sample.push({ artistId: item.artistId, from: item.from, to: item.to });
    }
    plan.cursor += 1;
    await persist();
    await ctx.yieldToEventLoop();
    if (plan.cursor < total) throw new CommandContinuation({});
  }

  const noun = options.kind === "rename"
    ? (options.mode === "preview" ? "to rename" : "renamed")
    : (options.mode === "preview" ? "to retag" : "retagged");
  ctx.updateCommandDescription(job, {
    progress: 100,
    description: `${verb} library ${phase} finished: ${plan.actionable} file(s) ${noun}, ${plan.checked} checked, ${total} artist(s)`,
  });
}

function isLibraryFileMaintenance(
  job: CommandModel,
): job is CommandModelOf<"RenameFiles"> | CommandModelOf<"RetagFiles"> {
  return (job.name === "RenameFiles" || job.name === "RetagFiles") && job.payload.library === true;
}

export function readLibraryMaintenanceCommand(commandId: number, name: CommandName) {
  if (!Number.isSafeInteger(commandId) || commandId < 1) return null;
  if (name !== "RenameFiles" && name !== "RetagFiles") return null;
  const job = CommandQueueManager.get(commandId);
  if (!job || job.name !== name || !isLibraryFileMaintenance(job)) return null;
  const plan = job.payload.libraryMaintenance ?? null;
  if (plan) assertCheckpoint(plan, plan.kind, plan.mode);
  return {
    commandId,
    status: job.status,
    mode: job.payload.dryRun === true ? "preview" as const : "apply" as const,
    kind: name === "RetagFiles" ? "retag" as const : "rename" as const,
    progress: plan ? {
      cursor: plan.cursor,
      total: plan.artistIds.length,
      checked: plan.checked,
      actionable: plan.actionable,
      collisions: plan.collisions,
    } : null,
    sample: plan?.sample ?? [],
    error: job.status === "failed" ? (job.error ?? null) : null,
  };
}
