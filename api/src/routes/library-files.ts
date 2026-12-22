import { queueDownloadMissingPass } from "../services/commands/scheduler.js";
import { CommandPriority, CommandTrigger } from "../services/commands/command-trigger.js";
import { Router } from "express";
import fs from "fs";
import path from "path";
import { pipeline } from "stream";
import { promisify } from "util";
import { db, withSqliteWriteGate } from "../database.js";
import { findLibraryFileById, findTextLibraryFileByPath } from "../services/mediafiles/library-files-query-service.js";
import { resolveStoredLibraryPath } from "../services/mediafiles/library-paths.js";
import { queueArtistWorkflow } from "../services/music/artist-workflow.js";
import {CommandNames} from "../services/commands/command-names.js";
import {CommandQueueManager} from "../services/commands/command-queue-manager.js";
import { RenameTrackFileService } from "../services/mediafiles/rename-track-file-service.js";
import { readLibraryMaintenanceCommand } from "../services/commands/library-maintenance-work.js";
import { requiresBrowserCompatibleAudioStream, spawnBrowserCompatibleAudioTranscode } from "../services/mediafiles/audioUtils.js";
import { rootScanRouteService } from "../services/mediafiles/root-scan-route-service.js";
import { isRequestValidationError, parseBoundedQueryInteger, RequestValidationError, getObjectBody, getRequiredInteger, getOptionalBoolean, rejectUnknownKeys } from "../utils/request-validation.js";
import { previewLibraryCleanup } from "../services/mediafiles/library-cleanup-plan.js";
import { readFileLyrics } from "../services/extras/lyrics/lyrics-resolver.js";
import { lyricLines } from "../services/extras/lyrics/lyric-sidecar.js";
import type { TrackFileLyricsContract } from "../contracts/lyrics.js";
import { libraryByteStreamPlan } from "../services/music/segmented-playback-cache.js";

import { parseFileSelectionIds } from "../services/mediafiles/file-selection.js";

const router = Router();
const streamPipeline = promisify(pipeline);

function parseFileTypes(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item || "").trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }

  if (typeof value === "string") {
    const items = value.split(",").map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }

  return undefined;
}

router.get("/cleanup/latest", (_req, res) => {
  try {
    const rows = db.prepare(`
      SELECT id, payload FROM commands
      WHERE name = 'RescanFolders' AND status = 'completed'
      ORDER BY id DESC
      LIMIT 30
    `).all() as Array<{ id: number; payload: string }>;
    for (const row of rows) {
      let body: { rootInventory?: { cleanupPlanVersion?: number } } = {};
      try { body = JSON.parse(row.payload) as typeof body; } catch { continue; }
      if (body.rootInventory?.cleanupPlanVersion === 1) {
        return res.json({ inventoryCommandId: row.id });
      }
    }
    res.status(404).json({ detail: "No completed library scan with a cleanup inventory. Run Scan Library Files first." });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/cleanup/preview", (req,res) => {
  try {
    if (req.query.inventoryCommandId === undefined) throw new RequestValidationError("inventoryCommandId is required");
    const exactInteger=(value:unknown,fallback:number):number=>{
      if (value === undefined) return fallback;
      if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value)<1) {
        throw new RequestValidationError("Cleanup selectors must be positive integers");
      }
      return Number(value);
    };
    const inventoryId=exactInteger(req.query.inventoryCommandId,0),limit=exactInteger(req.query.limit,50);
    if (limit>100) throw new RequestValidationError("Cleanup preview limit must be at most 100");
    if (req.query.afterPath !== undefined && (typeof req.query.afterPath !== "string" || req.query.afterPath.length>4096)) {
      throw new RequestValidationError("Invalid cleanup cursor");
    }
    res.json(previewLibraryCleanup(inventoryId,{limit,afterPath:req.query.afterPath as string | undefined}));
  } catch(error) {
    res.status(isRequestValidationError(error) ? 400 : 409).json({detail:error instanceof Error ? error.message : String(error)});
  }
});

router.post("/cleanup/apply",async(req,res)=>{
  try {
    const body=getObjectBody(req.body);rejectUnknownKeys(body,["inventoryCommandId","pruneEmptyFolders"]);
    const inventoryCommandId=getRequiredInteger(body,"inventoryCommandId");
    if (inventoryCommandId<1) throw new RequestValidationError("inventoryCommandId must be positive");
    const pruneEmptyFolders=getOptionalBoolean(body,"pruneEmptyFolders") ?? false;
    previewLibraryCleanup(inventoryCommandId,{limit:1});
    const commandId=await withSqliteWriteGate(()=>{
      previewLibraryCleanup(inventoryCommandId,{limit:1});
      return CommandQueueManager.push(CommandNames.CleanupLibrary,{inventoryCommandId,pruneEmptyFolders});
    }, "route:library-files:cleanup");
    res.status(202).json({commandId});
  } catch(error) {
    res.status(isRequestValidationError(error) ? 400 : 409).json({detail:error instanceof Error ? error.message : String(error)});
  }
});

router.get("/rename/preview", (req, res) => {
  try {
    const artistId = req.query.artistId as string | undefined;
    const albumId = req.query.albumId as string | undefined;
    const editionId = req.query.editionId as string | undefined;
    const releaseMbid = req.query.releaseMbid as string | undefined;
    const libraryRoot = req.query.libraryRoot as string | undefined;
    const fileTypes = parseFileTypes(req.query.fileTypes);
    const limit = parseBoundedQueryInteger(req.query.limit, 200, { min: 1, max: 500 });
    const offset = parseBoundedQueryInteger(req.query.offset, 0);

    const items = RenameTrackFileService.getRenamePreviews({ artistId, albumId, editionId, releaseMbid, libraryRoot, fileTypes, limit, offset });
    res.json({ items, limit, offset });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

function hasRenameScope(query: Record<string, unknown>): boolean {
  return [query.artistId, query.albumId, query.editionId, query.releaseMbid]
    .some((value) => String(value ?? "").trim().length > 0);
}

router.get("/rename/dry-run", (req, res) => {
  try {
    if (!hasRenameScope(req.query as Record<string, unknown>)) {
      return res.status(400).json({
        detail: "A library-wide rename preview runs in the background. POST /api/v1/mediaFile/rename/library/preview",
      });
    }
    const artistId = req.query.artistId as string | undefined;
    const albumId = req.query.albumId as string | undefined;
    const editionId = req.query.editionId as string | undefined;
    const releaseMbid = req.query.releaseMbid as string | undefined;
    const libraryRoot = req.query.libraryRoot as string | undefined;
    const fileTypes = parseFileTypes(req.query.fileTypes);
    const report = RenameTrackFileService.getRenameDryRun({
      artistId, albumId, editionId, releaseMbid, libraryRoot, fileTypes,
    });
    res.json(report);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/rename/library/preview", async (_req, res) => {
  try {
    const commandId = await withSqliteWriteGate(() => CommandQueueManager.push(
      CommandNames.RenameFiles,
      { library: true, dryRun: true, title: "Rename library preview" },
      "library-rename-preview",
      CommandPriority.Low,
      CommandTrigger.Manual,
    ), "route:library-files:rename-preview");
    res.status(202).json({ commandId });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/rename/library/preview", (req, res) => {
  try {
    const raw = req.query.commandId;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
      return res.status(400).json({ detail: "commandId is required" });
    }
    const commandId = Number(raw);
    const report = readLibraryMaintenanceCommand(commandId, CommandNames.RenameFiles);
    if (!report) {
      return res.status(404).json({ detail: "Rename library command was not found" });
    }
    res.json(report);
  } catch (error: any) {
    res.status(isRequestValidationError(error) ? 400 : 500).json({ detail: error.message });
  }
});

router.post("/rename/library/apply", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    rejectUnknownKeys(body, ["previewCommandId"]);
    const previewCommandId = getRequiredInteger(body, "previewCommandId");
    const preview = readLibraryMaintenanceCommand(previewCommandId, CommandNames.RenameFiles);
    if (!preview || preview.mode !== "preview" || preview.status !== "completed") {
      return res.status(400).json({ detail: "A completed library rename preview is required" });
    }
    const commandId = await withSqliteWriteGate(() => CommandQueueManager.push(
      CommandNames.RenameFiles,
      { library: true, dryRun: false, previewCommandId, title: "Rename library" },
      "library-rename-apply",
      CommandPriority.Low,
      CommandTrigger.Manual,
    ), "route:library-files:rename-apply");
    res.status(202).json({ commandId, previewCommandId });
  } catch (error: any) {
    res.status(isRequestValidationError(error) ? 400 : 500).json({ detail: error.message });
  }
});

/**
 * Resolve duplicate track files for one artist or album (one file per track per
 * library): unlinked copies are deleted, manual imports go to unmapped files,
 * ambiguous pairs are deleted and their artist's missing tracks are re-queued.
 * Scope is required so this never runs library-wide by accident.
 */
router.post("/rename/resolve-duplicates", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const artistId = typeof body.artistId === "string" ? body.artistId : undefined;
    const albumId = typeof body.albumId === "string" ? body.albumId : undefined;
    const editionId = typeof body.editionId === "string" ? body.editionId : undefined;
    if (!artistId && !albumId && !editionId) {
      return res.status(400).json({ detail: "artistId, albumId or editionId is required" });
    }
    const result = await RenameTrackFileService.resolveDuplicateTrackFiles({ artistId, albumId, editionId });
    const queued = result.redownloadArtistIds.length > 0
      ? await withSqliteWriteGate(
        () => queueDownloadMissingPass({ trigger: CommandTrigger.Manual, artistIds: result.redownloadArtistIds }),
        "rename:resolve-duplicates",
      )
      : null;
    res.json({ ...result, queued });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/rename/status", (req, res) => {
  try {
    const artistId = req.query.artistId as string | undefined;
    const albumId = req.query.albumId as string | undefined;
    const editionId = req.query.editionId as string | undefined;
    const releaseMbid = req.query.releaseMbid as string | undefined;
    const libraryRoot = req.query.libraryRoot as string | undefined;
    const fileTypes = parseFileTypes(req.query.fileTypes);
    const sampleLimit = parseBoundedQueryInteger(req.query.sampleLimit, 10, { min: 1, max: 100 });
    const scanLimit = parseBoundedQueryInteger(req.query.scanLimit, 25, { min: 1, max: 500 });

    const summary = RenameTrackFileService.getRenameStatus({ artistId, albumId, editionId, releaseMbid, libraryRoot, fileTypes, limit: scanLimit }, sampleLimit);
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/rename/apply", async (req, res) => {
  try {
    const ids = (req.body as any)?.ids as number[] | undefined;
    const applyAll = (req.body as any)?.applyAll === true;
    if ((!ids || !Array.isArray(ids) || ids.length === 0) && !applyAll) {
      return res.status(400).json({ detail: "ids array is required unless applyAll is true" });
    }

    const artistId = (req.body as any)?.artistId as string | undefined;
    const rawArtistIds = (req.body as any)?.artistIds;
    const artistIds = Array.isArray(rawArtistIds)
      ? rawArtistIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : (artistId ? [artistId.trim()] : undefined);
    const albumId = (req.body as any)?.albumId as string | undefined;
    const editionId = (req.body as any)?.editionId != null ? String((req.body as any).editionId).trim() : undefined;
    const releaseMbid = typeof (req.body as any)?.releaseMbid === "string" ? (req.body as any).releaseMbid.trim() : undefined;
    const libraryRoot = (req.body as any)?.libraryRoot as string | undefined;
    const fileTypes = parseFileTypes((req.body as any)?.fileTypes);
    const normalizedIds = parseFileSelectionIds(ids);

    if (applyAll && (!artistIds || artistIds.length === 0) && !albumId && !editionId) {
      return res.status(400).json({ detail: "artistId, artistIds, albumId, or editionId is required when applyAll is true" });
    }

    const isArtistWideRename = applyAll
      && Boolean(artistIds && artistIds.length > 0)
      && !albumId
      && !editionId
      && !releaseMbid
      && !libraryRoot
      && (!fileTypes || fileTypes.length === 0)
      && (!normalizedIds || normalizedIds.length === 0);
    const refId = applyAll
      ? (isArtistWideRename
        ? (artistIds && artistIds.length === 1 ? artistIds[0] : `rename-artist-bulk:${artistIds?.length ?? 0}`)
        : `rename-files:${JSON.stringify({ artistId: artistId || null, albumId: albumId || null, editionId: editionId || null, releaseMbid: releaseMbid || null, libraryRoot: libraryRoot || null, fileTypes: fileTypes || [] })}`)
      : undefined;

    const commandId = await withSqliteWriteGate(
      () => isArtistWideRename && artistIds && artistIds.length > 0
        ? CommandQueueManager.push(CommandNames.RenameArtist, {
          artistId: artistIds[0],
          artistIds,
        }, refId, CommandPriority.Interactive, CommandTrigger.Manual)
        : CommandQueueManager.push(CommandNames.RenameFiles, {
          ids: normalizedIds,
          applyAll,
          artistId: artistIds?.[0] ?? artistId,
          albumId,
          editionId,
          releaseMbid,
          libraryRoot,
          fileTypes,
        }, refId, CommandPriority.Interactive, CommandTrigger.Manual),
     "route:library-files:rename");

    res.json({
      success: true,
      queued: commandId !== -1,
      commandId,
      message: "Rename task queued",
    });
  } catch (error: any) {
    res.status(isRequestValidationError(error) ? 400 : 500).json({ detail: error.message });
  }
});

// Get text content of a file (for lyrics, etc.)
router.get("/content", (req, res) => {
  try {
    const filePath = req.query.path as string | undefined;
    if (!filePath) {
      return res.status(400).json({ detail: "path query parameter is required" });
    }

    // Security: Verify the file is in our database (prevents arbitrary file reads)
    const file = findTextLibraryFileByPath(filePath);
    if (!file) {
      return res.status(404).json({ detail: "File not found in library" });
    }

    // Only allow text file types
    const allowedTypes = ["lyrics", "bio", "review", "nfo"];
    if (!allowedTypes.includes(file.file_type)) {
      return res.status(400).json({ detail: "Content retrieval only supported for text files" });
    }

    const resolvedPath = resolveStoredLibraryPath({
      filePath,
      libraryRoot: file.library_root,
      relativePath: file.relative_path,
    });

    // Check if file exists
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ detail: "File not found on disk" });
    }

    // Read and return content
    const content = fs.readFileSync(resolvedPath, "utf-8");
    res.type("text/plain").send(content);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/:id/lyrics", async (req, res) => {
  try {
    const file = findLibraryFileById(Number(req.params.id));
    if (!file) {
      return res.status(404).json({ detail: "File not found in library" });
    }
    const lyrics = await readFileLyrics(resolveStoredLibraryPath({
      filePath: file.file_path,
      libraryRoot: file.library_root,
      relativePath: file.relative_path,
    }));
    const body: TrackFileLyricsContract = {
      synchronized: lyrics?.synchronized ?? false,
      lines: lyrics ? lyricLines(lyrics) : [],
    };
    res.json(body);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

// Stream media files (audio, video, images)
router.get("/stream/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ detail: "Invalid file ID" });
    }

    // Get file from database
    const file = findLibraryFileById(id);
    if (!file) {
      return res.status(404).json({ detail: "File not found in library" });
    }

    const filePath = resolveStoredLibraryPath({
      filePath: file.file_path,
      libraryRoot: file.library_root,
      relativePath: file.relative_path,
    });

    // Check if file exists on disk
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ detail: "File not found on disk" });
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const ext = path.extname(filePath).toLowerCase();
    // `compatible=1`: this browser cannot decode the file as it is, such as ALAC in Chrome.
    const compatibleRequested = req.query.compatible === "1" && String(file.file_type || "track") === "track";
    const useBrowserCompatibleAudioStream = compatibleRequested || requiresBrowserCompatibleAudioStream({
      fileType: file.file_type,
      quality: file.quality,
      codec: file.codec,
      extension: ext,
    });

    // Determine content type
    const mimeTypes: Record<string, string> = {
      ".flac": "audio/flac",
      ".mp3": "audio/mpeg",
      ".m4a": "audio/mp4",
      ".aac": "audio/aac",
      ".ogg": "audio/ogg",
      ".wav": "audio/wav",
      ".mp4": "video/mp4",
      ".mkv": "video/x-matroska",
      ".webm": "video/webm",
      ".mov": "video/quicktime",
      ".ts": "video/mp2t",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".png": "image/png",
      ".webp": "image/webp",
      ".gif": "image/gif",
    };
    const contentType = mimeTypes[ext] || "application/octet-stream";

    if (useBrowserCompatibleAudioStream) {
      // A live conversion has no byte ranges, so the player seeks by asking for a new start.
      const startSeconds = Math.min(Math.max(Number(req.query.start) || 0, 0), 86_400);
      const child = spawnBrowserCompatibleAudioTranscode(filePath, { startSeconds });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-8192);
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("close", (code, signal) => resolve({ code, signal }));
        child.once("error", reject);
      });
      const spawnedPromise = new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      const cleanupChild = () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
        }
      };

      req.once("close", cleanupChild);
      res.once("close", cleanupChild);

      try {
        await spawnedPromise;

        res.writeHead(200, {
          "Content-Type": "audio/mp4",
          "Cache-Control": "no-store",
          "Accept-Ranges": "none",
        });

        await streamPipeline(child.stdout, res);

        const { code, signal } = await exitPromise;
        if ((code ?? 0) !== 0 && signal == null) {
          console.error(`[library-files] Browser-compatible audio transcode exited with code ${code}: ${stderr.trim() || "unknown error"}`);
        }
        return;
      } finally {
        req.off("close", cleanupChild);
        res.off("close", cleanupChild);
        cleanupChild();
      }
    }

    const rangeHeader = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range;
    const plan = libraryByteStreamPlan(fileSize, rangeHeader, contentType);
    res.writeHead(plan.status, plan.headers);
    if (plan.status === 416 || plan.start == null || plan.end == null) {
      res.end();
      return;
    }
    await streamPipeline(fs.createReadStream(filePath, { start: plan.start, end: plan.end }), res);
  } catch (error: any) {
    if (error?.code === "ERR_STREAM_PREMATURE_CLOSE") {
      return;
    }
    console.error("[library-files] Stream error:", error);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(500).json({ detail: error.message });
  }
});

/**
 * POST /api/v1/mediaFile/scan/:artistId
 * Trigger a library scan for a specific artist.
 * Queues the local scan/import phase only.
 */
router.post("/scan/:artistId", async (req, res) => {
  try {
    const { artistId } = req.params;
    const artist = db.prepare("SELECT id, name FROM ArtistMetadata WHERE id = ?").get(artistId) as any;
    if (!artist) {
      return res.status(404).json({ detail: `Artist ${artistId} not found` });
    }

    // Through the write gate: a bare write failed with "database is locked"
    // whenever a curation or refresh pass held the writer.
    const commandId = await withSqliteWriteGate(() => queueArtistWorkflow({
      artistId,
      artistName: artist.name,
      workflow: "library-scan",
      trigger: CommandTrigger.Manual,
    }), "route:library-files:artist-scan");

    res.json({ success: true, commandId, message: `Library scan queued for ${artist.name}` });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

/**
 * POST /api/v1/mediaFile/scan-roots
 * Queue a root folder scan that discovers unknown folders in all library roots,
 * runs the shared import decision pipeline, and imports anything it can identify.
 */
router.post("/scan-roots", async (req, res) => {
  try {
    const commandId = await withSqliteWriteGate(() =>
      rootScanRouteService.queueRootScan({
        trigger: CommandTrigger.Manual,
        fullProcessing: req.body?.fullProcessing,
        monitorArtist: req.body?.monitorArtist,
      }),
     "route:library-files:root-scan");
    res.json({ success: true, commandId, message: "Root folder scan queued" });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

export default router;


