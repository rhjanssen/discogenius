import { db } from "../../database.js";
import type { CommandName } from "./command-names.js";
import { getCommandDefinition } from "./command-registry.js";
import { CommandFileWorkRepository } from "./command-file-work-repository.js";
import { reclaimRenameCheckpoint } from "./rename-work.js";
import type { CommandBodyCommon, FileWorkRestartResume } from "./command-bodies.js";

export interface FileCheckpointDisplay {
    progress: number;
    progressCurrent: number;
    progressTotal: number;
    description: string;
    settled: number;
    total: number;
    skippedFiles: number;
}

export function fileCheckpointResumePrefix(payload: { restartResume?: FileWorkRestartResume } | null | undefined): string {
    return payload?.restartResume ? "resumed after restart - " : "";
}

/** Reclaim the in-flight file and describe the command from the checkpoint.
 * Returns null for commands that are not file-checkpoint resumable. Runs
 * inside the caller's transaction so a failed requeue does not burn a claim. */
export function prepareFileCheckpointResume(name: CommandName, commandId: number): FileCheckpointDisplay | null {
    const definition = getCommandDefinition(name);
    const kind = definition.fileWorkCheckpoint;
    if (!kind) return null;
    const payload = db.prepare("SELECT payload FROM commands WHERE id = ?").pluck().get(commandId) as string | null;
    const library = payload ? (JSON.parse(payload) as CommandBodyCommon).libraryMaintenance : undefined;
    if (library || kind === "library") {
        const settled = library?.cursor ?? 0;
        const total = library?.artistIds.length ?? 0;
        return {
            progress: Math.max(1, Math.min(99, Math.round(settled / Math.max(total, 1) * 100))),
            progressCurrent: settled,
            progressTotal: Math.max(total, 1),
            description: `${definition.name}: resumed after restart, ${settled} of ${total} artists done`,
            settled,
            total,
            skippedFiles: 0,
        };
    }
    const checkpoint = kind === "rename"
        ? reclaimRenameCheckpoint(commandId)
        : CommandFileWorkRepository.reclaimInFlight(commandId);
    const label = kind === "rename" ? "Rename" : "Retag";
    const description = checkpoint.total > 0
        ? `${label} — resumed after restart, ${checkpoint.cursor}/${checkpoint.total} files already settled`
        : `${label} — resumed after restart; choosing files`;
    const progress = checkpoint.total > 0
        ? Math.min(99, 5 + Math.floor(checkpoint.cursor / checkpoint.total * 90))
        : 1;
    return {
        progress,
        progressCurrent: checkpoint.cursor,
        progressTotal: Math.max(checkpoint.total, 1),
        description,
        settled: checkpoint.cursor,
        total: checkpoint.total,
        skippedFiles: checkpoint.skippedFiles,
    };
}
