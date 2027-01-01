import path from "node:path";
import fs from "node:fs";
import { db, withSqliteWriteGate } from "../../database.js";
import { MEDIA_FILE_EXTENSIONS, SUPPORTED_IMPORT_EXTENSIONS } from "./import-discovery.js";
import { isMediaRewriteTemporaryName } from "./media-file-rewrite.js";
import { inspectInventorySidecar } from "./inventory-sidecars.js";
import { linkedLibraryPathExists } from "./linked-library-path.js";
import { unicodeSpellings } from "./path-utils.js";
import { cleanupFileIdentity, LibraryCleanupJournal } from "./library-cleanup-journal.js";
import type { RescanFoldersCommand } from "../commands/command-bodies.js";

type Reason = "unowned" | "unresolved_sidecar" | "review_sidecar";
export type CleanupCandidate = {file_path:string;root_path:string;source_identity:string;reason:Reason};
/** Playlists of the user, and the ones Discogenius writes, belong to no album. */
const PLAYLIST_EXTENSIONS = new Set([".m3u", ".m3u8", ".pls", ".wpl", ".zpl", ".xspf"]);
function protectedPath(file:string): boolean {
    const extension = path.extname(file).toLowerCase();
    if (MEDIA_FILE_EXTENSIONS.has(extension) && !SUPPORTED_IMPORT_EXTENSIONS.has(extension)) return true;
    return PLAYLIST_EXTENSIONS.has(extension) || linkedLibraryPathExists(file) || Boolean(db.prepare(
        "SELECT 1 FROM UnmappedFiles WHERE file_path IN (SELECT value FROM json_each(?)) LIMIT 1",
    ).get(JSON.stringify(unicodeSpellings(file))));
}
function classify(file:string,root:string,siblings:string[]): Reason | undefined {
    if (protectedPath(file) || isMediaRewriteTemporaryName(path.basename(file))) return undefined;
    if (SUPPORTED_IMPORT_EXTENSIONS.has(path.extname(file).toLowerCase())) {
        if (fs.lstatSync(file).size === 0) return "unowned";
        throw new Error(`Applicable media was not registered during inventory: ${file}`);
    }
    const decision=inspectInventorySidecar(file,root,siblings);
    if (decision.status === "owned") return undefined;
    if (decision.status === "review_sidecar") return "review_sidecar";
    return decision.status === "not_sidecar" ? "unowned" : "unresolved_sidecar";
}

/** Collect during the already bounded root traversal. No additional disk walk
 * and no destructive action; a completed witnessed inventory is required below. */
export async function recordCleanupCandidate(inventoryId:number,file:string,root:string,siblings:string[],assertOwner:()=>void): Promise<void> {
    const reason=classify(file,root,siblings);
    if (!reason) return;
    const witness=cleanupFileIdentity(file,root);
    await withSqliteWriteGate(()=>{
        assertOwner();
        if (cleanupFileIdentity(file,root) !== witness || classify(file,root,siblings) !== reason) {
            throw new Error(`Cleanup candidate changed during inventory: ${file}`);
        }
        db.prepare(`INSERT INTO LibraryCleanupCandidates(inventory_command_id,file_path,root_path,source_identity,reason)
            VALUES(?,?,?,?,?) ON CONFLICT(inventory_command_id,file_path) DO UPDATE SET
            root_path=excluded.root_path,source_identity=excluded.source_identity,reason=excluded.reason`)
            .run(inventoryId,file,root,witness,reason);
    },"scan:cleanup-candidate");
}

/** The last completed scan that listed what a cleanup may remove. */
export function latestCleanupInventory(): number | null {
    return db.prepare(`SELECT id FROM commands WHERE name='RescanFolders' AND status='completed' AND json_valid(payload)
        AND json_extract(payload,'$.rootInventory.cleanupPlanVersion')=1 ORDER BY id DESC LIMIT 1`).pluck().get() as number | undefined ?? null;
}

export function previewLibraryCleanup(inventoryId:number,options:{limit?:number;afterPath?:string}={}) {
    const limit=options.limit ?? 50,afterPath=options.afterPath ?? "";
    if (!Number.isSafeInteger(inventoryId) || inventoryId<1 || !Number.isSafeInteger(limit) || limit<1 || limit>100
        || typeof afterPath !== "string" || afterPath.length>4096) throw new Error("Invalid cleanup preview selection");
    const job=db.prepare("SELECT payload FROM commands WHERE id=?").get(inventoryId) as {payload:string} | undefined;
    const body=job ? JSON.parse(job.payload) as RescanFoldersCommand : undefined;
    if (body?.rootInventory?.cleanupPlanVersion !== 1) throw new Error("Cleanup preview requires a fresh witnessed candidate inventory");
    const scanned=body.rootInventory.roots.filter(root=>!body.rootInventory!.missingRoots.includes(root.path));
    if (!scanned.length) throw new Error("No library folder was available during the last scan. Run Scan Library Files again.");
    for (const root of scanned) LibraryCleanupJournal.inventoryWitness(inventoryId,root.path);
    const roots=new Set(scanned.map(root=>root.path));
    const rows=db.prepare(`SELECT file_path,root_path,source_identity,reason FROM LibraryCleanupCandidates
        WHERE inventory_command_id=? AND file_path>? ORDER BY file_path LIMIT ?`).all(inventoryId,afterPath,limit+1) as CleanupCandidate[];
    const entries=rows.slice(0,limit).map(row=>{
        let reason:string=row.reason;
        const outcome=db.prepare("SELECT status,reason,prune_error FROM LibraryCleanupResults WHERE inventory_command_id=? AND file_path=?")
            .get(inventoryId,row.file_path) as {status:string;reason:string;prune_error:string|null} | undefined;
        if (!roots.has(row.root_path)) reason="outside_current_roots";
        else if (protectedPath(row.file_path)) reason="now_owned_or_reviewed";
        else if (outcome?.status === "deleted") reason=fs.existsSync(row.file_path) ? "file_changed" : "already_removed";
        else {
            try { if (cleanupFileIdentity(row.file_path,row.root_path)!==row.source_identity) reason="file_changed"; }
            catch { reason="file_unavailable"; }
        }
        return {path:row.file_path,rootPath:row.root_path,reason,eligible:reason === "unowned" || reason === "unresolved_sidecar",
            ...(outcome ? {outcome:{status:outcome.status,reason:outcome.reason,pruneError:outcome.prune_error}} : {})};
    });
    return {inventoryCommandId:inventoryId,entries,nextCursor:rows.length>limit ? entries.at(-1)!.path : null};
}

/** Retire candidates from earlier inventories that no queued/started CleanupLibrary still references.
 * LibraryCleanupResults cascades automatically on candidate deletion. */
export function retireSupersededCleanupCandidates(currentInventoryId: number): number {
    if (!Number.isSafeInteger(currentInventoryId) || currentInventoryId < 1) {
        throw new Error("Invalid inventory command id");
    }
    return db.prepare(`DELETE FROM LibraryCleanupCandidates
        WHERE inventory_command_id < ?
          AND inventory_command_id NOT IN (
              SELECT CAST(json_extract(payload, '$.inventoryCommandId') AS INTEGER)
              FROM commands
              WHERE name = 'CleanupLibrary'
                AND status IN ('queued', 'started')
                AND json_extract(payload, '$.inventoryCommandId') IS NOT NULL
          )`).run(currentInventoryId).changes;
}
