import { Router } from "express";
import { authMiddleware } from "../middleware/auth.js";
import { withSqliteWriteGate } from "../database.js";
import { CommandNames } from "../services/commands/command-names.js";
import { CommandQueueManager } from "../services/commands/command-queue-manager.js";
import { UnmappedFilesService } from "../services/mediafiles/unmapped-files.js";
import { moveToUnmapped } from "../services/mediafiles/duplicate-track-files.js";
import {
    getEnumValue,
    getObjectBody,
    getRequiredIdentifier,
    getRequiredInteger,
    getRequiredIntegerArray,
    isRequestValidationError,
    parseBoundedQueryInteger,
    rejectUnknownKeys,
} from "../utils/request-validation.js";

const router = Router();
router.use(authMiddleware);
const unmappedFilesService = new UnmappedFilesService();
const fileActionValues = ["ignore", "unignore", "delete", "map"] as const;
const bulkActionValues = ["ignore", "unignore", "delete"] as const;

function queueCanonicalVideoImport(canonicalVideo: {
    libraryId: number;
    mappings: Array<{ unmappedFileId: number; recordingId: number }>;
}): Promise<number> {
    const sortedIds = canonicalVideo.mappings
        .map((mapping) => mapping.unmappedFileId)
        .sort((left, right) => left - right);
    return withSqliteWriteGate(() =>
        CommandQueueManager.push(
            CommandNames.ImportUnmappedFiles,
            {
                canonicalVideo,
                title: "Importing canonical videos",
                description: `Importing ${canonicalVideo.mappings.length} mapped video${canonicalVideo.mappings.length === 1 ? "" : "s"}`,
            },
            `canonical-video-import:${canonicalVideo.libraryId}:${sortedIds.join(",")}`,
        ),
     "route:unmapped");
}

function queueCanonicalUnmappedImport(canonical: {
    libraryId: number;
    editionId: number;
    force?: boolean;
    mappings: Array<{ unmappedFileId: number; trackId: number }>;
}): Promise<number> {
    const sortedIds = canonical.mappings
        .map((mapping) => mapping.unmappedFileId)
        .sort((left, right) => left - right);
    return withSqliteWriteGate(() =>
        CommandQueueManager.push(
            CommandNames.ImportUnmappedFiles,
            {
                canonical,
                title: "Importing canonical files",
                description: `Importing ${canonical.mappings.length} mapped file${canonical.mappings.length === 1 ? "" : "s"}`,
            },
            `canonical-unmapped-import:${canonical.libraryId}:${canonical.editionId}:${sortedIds.join(",")}`,
        ),
     "route:unmapped");
}

/**
 * GET /api/unmapped
 * Returns a page of unmapped local files.
 *
 * Candidate identification is Interactive Import, not list. Lidarr's unmapped
 * table is path/size/date only; scoring every folder here stalled the API for
 * ~20s on the live library.
 */
router.get("/", (req, res) => {
    try {
        const limit = parseBoundedQueryInteger(req.query.limit, 100, { min: 1, max: 500 });
        const offset = parseBoundedQueryInteger(req.query.offset, 0);
        const result = unmappedFilesService.listFiles(limit, offset);

        res.json({
            ...result,
            candidates: {},
            limit,
            offset,
            hasMore: offset + result.items.length < result.total,
        });
    } catch (e: any) {
        console.error("[Unmapped API] Error fetching unmapped files:", e);
        res.status(500).json({ error: e.message || "Failed to fetch unmapped files" });
    }
});

router.get("/canonical/libraries", (_req, res) => {
    const libraries = unmappedFilesService.listManualImportLibraries();
    res.json(libraries);
});

router.get("/canonical/releases/:releaseIdentity", (req, res) => {
    try {
        const release = unmappedFilesService.getCanonicalImportRelease(req.params.releaseIdentity);
        if (!release) return res.status(404).json({ error: "Canonical release not found" });
        res.json(release);
    } catch (error: any) {
        res.status(500).json({ error: error.message || "Failed to load canonical release" });
    }
});

router.post("/canonical-import", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        const rawMappings = body.mappings;
        if (!Array.isArray(rawMappings) || rawMappings.length === 0) {
            return res.status(400).json({ error: "mappings must be a non-empty array" });
        }
        const mappings = rawMappings.map((entry, index) => {
            const mapping = getObjectBody(entry, `mappings[${index}] must be a JSON object`);
            rejectUnknownKeys(mapping, ["unmappedFileId", "trackId"], `mappings[${index}]`);
            return {
                unmappedFileId: getRequiredInteger(mapping, "unmappedFileId"),
                trackId: getRequiredInteger(mapping, "trackId"),
            };
        });
        if (body.force !== undefined && typeof body.force !== "boolean") {
            return res.status(400).json({ error: "force must be a boolean" });
        }
        const canonical = {
            libraryId: getRequiredInteger(body, "libraryId"),
            editionId: getRequiredInteger(body, "editionId"),
            ...(body.force === true ? { force: true } : {}),
            mappings,
        };
        const commandId = await queueCanonicalUnmappedImport(canonical);
        res.status(202).json({
            success: true,
            queued: commandId !== -1,
            commandId,
            message: `Queued canonical import for ${mappings.length} mapped file${mappings.length === 1 ? "" : "s"}.`,
        });
    } catch (error: any) {
        if (isRequestValidationError(error)) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: error.message || "Failed to queue canonical import" });
    }
});

router.post("/canonical/acoustid", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        rejectUnknownKeys(body, ["unmappedFileId"]);
        const result = await unmappedFilesService.identifyFileByAcoustId(
            getRequiredInteger(body, "unmappedFileId"),
        );
        res.json(result);
    } catch (error: any) {
        if (isRequestValidationError(error)) {
            return res.status(400).json({ error: error.message });
        }
        const message = error?.message || "AcoustID identification failed";
        const status = /not found|missing from disk/i.test(message) ? 404 : 422;
        res.status(status).json({ error: message });
    }
});

router.post("/canonical-video-import", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        rejectUnknownKeys(body, ["libraryId", "mappings"]);
        if (!Array.isArray(body.mappings) || body.mappings.length === 0) {
            return res.status(400).json({ error: "mappings must be a non-empty array" });
        }
        const mappings = body.mappings.map((entry, index) => {
            const mapping = getObjectBody(entry, `mappings[${index}] must be a JSON object`);
            rejectUnknownKeys(mapping, ["unmappedFileId", "recordingId"], `mappings[${index}]`);
            return {
                unmappedFileId: getRequiredInteger(mapping, "unmappedFileId"),
                recordingId: getRequiredInteger(mapping, "recordingId"),
            };
        });
        const canonicalVideo = {
            libraryId: getRequiredInteger(body, "libraryId"),
            mappings,
        };
        const commandId = await queueCanonicalVideoImport(canonicalVideo);
        res.status(202).json({
            success: true,
            queued: commandId !== -1,
            commandId,
            message: `Queued canonical video import for ${mappings.length} file${mappings.length === 1 ? "" : "s"}.`,
        });
    } catch (error: any) {
        if (isRequestValidationError(error)) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: error.message || "Failed to queue canonical video import" });
    }
});

/**
 * POST /api/unmapped/:id/action
 * Perform an action (ignore, delete, map) on an unmapped file.
 */
router.post("/:id/action", async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);

    try {
        const body = getObjectBody(req.body);
        const action = getEnumValue(body, "action", fileActionValues);

        const file = unmappedFilesService.getFile(id);
        if (!file) {
            res.status(404).json({ error: "File not found in tracking DB" });
            return;
        }

        switch (action) {
            case "ignore":
                await withSqliteWriteGate(() => unmappedFilesService.setIgnored(id, true), "route:unmapped");
                res.json({ success: true, message: "File ignored" });
                break;

            case "unignore":
                await withSqliteWriteGate(() => unmappedFilesService.setIgnored(id, false), "route:unmapped");
                res.json({ success: true, message: "File restored" });
                break;

            case "delete":
                await withSqliteWriteGate(() => unmappedFilesService.deleteFile(id), "route:unmapped");
                res.json({ success: true, message: "File deleted" });
                break;

            case "map":
                res.status(410).json({
                    error: "Provider-keyed manual import was removed; use canonical MusicBrainz import",
                });
                break;

            default:
                res.status(400).json({ error: "Invalid action" });
                return;
        }
    } catch (e: any) {
        if (isRequestValidationError(e)) {
            return res.status(400).json({ error: e.message });
        }

        console.error(`[Unmapped API] Error performing action on ${id}:`, e);
        res.status(500).json({ error: e.message || "Failed to perform action" });
    }
});

router.post("/identify", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        const entityType = typeof body.entityType === "string" ? body.entityType : undefined;

        if (entityType === "video") {
            return res.status(410).json({
                error: "Provider-keyed video identification was removed; select a canonical MusicBrainz Recording",
            });
        }

        const fileIds = getRequiredIntegerArray(body, "fileIds");
        // The identity of a release group is a MusicBrainz release-group MBID.
        // `tidalAlbumId` is retained only as a backwards-compatible alias for
        // older clients; identification is catalog-only and never provider-keyed.
        const releaseGroupMbid = getRequiredIdentifier(
            { value: body.releaseGroupMbid ?? body.albumId ?? body.tidalAlbumId },
            "value",
        );

        const result = await unmappedFilesService.identifyAgainstAlbum(fileIds, releaseGroupMbid);
        res.json({ success: true, ...result });
    } catch (error: any) {
        if (isRequestValidationError(error)) {
            return res.status(400).json({ error: error.message });
        }

        console.error("[Unmapped API] Error identifying files:", error);
        res.status(500).json({ error: error.message || "Failed to identify files" });
    }
});

/**
 * POST /api/unmapped/auto-import
 * Body: { ids: number[], dryRun?: boolean }
 * Groups the files by folder and imports each folder whose tags prove one
 * catalog release (docs/PRODUCT_VISION.md ADR-2). dryRun reports the planned
 * monitor, rename, retag, and cover actions and does not queue work, write
 * catalog rows, or touch files.
 */
router.post("/auto-import", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        rejectUnknownKeys(body, ["ids", "dryRun"]);
        if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
            return res.status(400).json({ error: "dryRun must be a boolean" });
        }
        const ids = getRequiredIntegerArray(body, "ids");
        const result = await unmappedFilesService.autoImportByIds(ids, { dryRun: body.dryRun === true });
        res.json(result);
    } catch (error: any) {
        if (isRequestValidationError(error)) {
            return res.status(400).json({ error: error.message });
        }
        console.error("[Unmapped API] Error auto-importing files:", error);
        res.status(500).json({ error: error.message || "Failed to auto-import files" });
    }
});

/**
 * POST /api/unmapped/unlink
 * Release linked track files back to unmapped so they can be re-matched. Only
 * the database link changes; the files stay where they are (reversible).
 */
router.post("/unlink", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        const ids = getRequiredIntegerArray(body, "trackFileIds");
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "Unlinked for re-matching";
        const unlinked = await withSqliteWriteGate(() => ids.filter((id) => moveToUnmapped(id, reason)), "route:unmapped");
        res.json({ unlinked });
    } catch (error: any) {
        res.status(400).json({ error: error.message || "Failed to unlink track files" });
    }
});

/**
 * POST /api/unmapped/bulk-map
 * Provider-keyed bulk mapping was retired in favor of typed canonical imports.
 */
router.post("/bulk-map", (_req, res) => {
    res.status(410).json({
        error: "Provider-keyed manual import was removed; use canonical MusicBrainz import",
    });
});

router.post("/delete/preview", (req, res) => {
    try {
        const body = getObjectBody(req.body ?? {});
        rejectUnknownKeys(body, ["limit", "offset"]);
        const limit = body.limit === undefined ? 100 : getRequiredInteger(body, "limit");
        const offset = body.offset === undefined ? 0 : getRequiredInteger(body, "offset");
        if (limit < 1 || limit > 200 || offset < 0) {
            return res.status(400).json({ error: "limit must be 1 to 200 and offset must be at least 0" });
        }
        res.json(unmappedFilesService.previewDeletion(limit, offset));
    } catch (error: any) {
        res.status(isRequestValidationError(error) ? 400 : 500).json({ error: error.message || "Failed to preview unmapped deletion" });
    }
});

router.post("/delete/apply", async (req, res) => {
    try {
        const body = getObjectBody(req.body);
        rejectUnknownKeys(body, ["confirm", "all", "ids"]);
        if (body.confirm !== true) {
            return res.status(400).json({ error: "confirm: true is required" });
        }
        if (body.all === true && body.ids !== undefined) {
            return res.status(400).json({ error: "Pass all or ids, not both" });
        }
        const ids = body.all === true
            ? unmappedFilesService.listDeletionIds()
            : getRequiredIntegerArray(body, "ids");
        let deleted = 0;
        for (let index = 0; index < ids.length; index += 25) {
            const chunk = ids.slice(index, index + 25);
            deleted += await withSqliteWriteGate(() => unmappedFilesService.deleteFiles(chunk), "route:unmapped");
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        res.json({ deleted });
    } catch (error: any) {
        res.status(isRequestValidationError(error) ? 400 : 500).json({ error: error.message || "Failed to delete unmapped files" });
    }
});

router.post("/bulk-action", async (req, res) => {
    let actionLabel = "unknown";

    try {
        const body = getObjectBody(req.body);
        const ids = getRequiredIntegerArray(body, "ids");
        const action = getEnumValue(body, "action", bulkActionValues);
        actionLabel = action;

        switch (action) {
            case "ignore": {
                const affected = await withSqliteWriteGate(() => unmappedFilesService.setIgnoredBulk(ids, true), "route:unmapped");
                res.json({ success: true, message: `Ignored ${affected} file${affected === 1 ? "" : "s"}` });
                return;
            }
            case "unignore": {
                const affected = await withSqliteWriteGate(() => unmappedFilesService.setIgnoredBulk(ids, false), "route:unmapped");
                res.json({ success: true, message: `Restored ${affected} file${affected === 1 ? "" : "s"}` });
                return;
            }
            case "delete": {
                const affected = await withSqliteWriteGate(() => unmappedFilesService.deleteFiles(ids), "route:unmapped");
                res.json({ success: true, message: `Deleted ${affected} file${affected === 1 ? "" : "s"}` });
                return;
            }
            default:
                res.status(400).json({ error: "Invalid action" });
                return;
        }
    } catch (e: any) {
        if (isRequestValidationError(e)) {
            return res.status(400).json({ error: e.message });
        }

        console.error(`[Unmapped API] Error performing bulk action ${actionLabel}:`, e);
        res.status(500).json({ error: e.message || "Failed to perform bulk action" });
    }
});

export default router;
