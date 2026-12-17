import { Router } from "express";
import { db, withSqliteWriteGate } from "../database.js";
import { AudioTagService, isAudioTagMaintenanceEnabled } from "../services/mediafiles/audio-tag-service.js";
import { getConfigSection } from "../services/config/config.js";
import { readLibraryMaintenanceCommand } from "../services/commands/library-maintenance-work.js";
import { parseFileSelectionIds } from "../services/mediafiles/file-selection.js";
import { listDerivativeSourceFiles } from "../services/metadata/derivative-release.js";
import { CommandNames } from "../services/commands/command-names.js";
import { CommandQueueManager } from "../services/commands/command-queue-manager.js";
import { CommandPriority, CommandTrigger } from "../services/commands/command-trigger.js";
import { isRequestValidationError, parseBoundedQueryInteger } from "../utils/request-validation.js";

const router = Router();

router.get("/", async (req, res) => {
  try {
    const artistId = req.query.artistId as string | undefined;
    const albumId = req.query.albumId as string | undefined;
    const editionId = req.query.editionId as string | undefined;
    const releaseMbid = req.query.releaseMbid as string | undefined;
    const limit = parseBoundedQueryInteger(req.query.limit, 200, { min: 1, max: 2000 });
    const offset = parseBoundedQueryInteger(req.query.offset, 0);

    const items = await AudioTagService.preview({ artistId, albumId, editionId, releaseMbid, limit, offset });
    res.json({ items, limit, offset });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/status", async (req, res) => {
  try {
    const albumId = req.query.albumId as string | undefined;
    const editionId = req.query.editionId as string | undefined;
    const releaseMbid = req.query.releaseMbid as string | undefined;
    if (![albumId, editionId, releaseMbid].some((value) => String(value ?? "").trim().length > 0)) {
      return res.status(400).json({
        detail: "An artist or library retag preview runs in the background. POST /api/v1/retag/library/preview",
      });
    }
    const artistId = req.query.artistId as string | undefined;
    const sampleLimit = parseBoundedQueryInteger(req.query.sampleLimit, 10, { min: 1, max: 100 });
    const scanLimit = parseBoundedQueryInteger(req.query.scanLimit, 25, { min: 1, max: 500 });

    const summary = await AudioTagService.getStatus({ artistId, albumId, editionId, releaseMbid, limit: scanLimit }, sampleLimit);
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/library/preview", async (_req, res) => {
  try {
    const commandId = await withSqliteWriteGate(() => CommandQueueManager.push(
      CommandNames.RetagFiles,
      { library: true, dryRun: true, title: "Retag library preview" },
      "library-retag-preview",
      CommandPriority.Low,
      CommandTrigger.Manual,
    ), "route:retag");
    res.status(202).json({ commandId });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/library/preview", (req, res) => {
  try {
    const raw = req.query.commandId;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
      return res.status(400).json({ detail: "commandId is required" });
    }
    const report = readLibraryMaintenanceCommand(Number(raw), CommandNames.RetagFiles);
    if (!report) {
      return res.status(404).json({ detail: "Retag library command was not found" });
    }
    res.json(report);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/library/apply", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const previewCommandId = Number(body.previewCommandId);
    if (!Number.isSafeInteger(previewCommandId) || previewCommandId < 1) {
      return res.status(400).json({ detail: "previewCommandId is required" });
    }
    const preview = readLibraryMaintenanceCommand(previewCommandId, CommandNames.RetagFiles);
    if (!preview || preview.mode !== "preview" || preview.status !== "completed") {
      return res.status(400).json({ detail: "A completed library retag preview is required" });
    }
    if (!isAudioTagMaintenanceEnabled(getConfigSection("metadata"))) {
      return res.status(400).json({ detail: "Enable fingerprinting, imported audio tag correction, or ReplayGain tagging before applying retag operations." });
    }
    const commandId = await withSqliteWriteGate(() => CommandQueueManager.push(
      CommandNames.RetagFiles,
      { library: true, dryRun: false, previewCommandId, title: "Retag library" },
      "library-retag-apply",
      CommandPriority.Low,
      CommandTrigger.Manual,
    ), "route:retag");
    res.status(202).json({ commandId, previewCommandId });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/apply", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ids = body.ids as number[] | undefined;
    const applyAll = body.applyAll === true;
    if ((!ids || !Array.isArray(ids) || ids.length === 0) && !applyAll) {
      return res.status(400).json({ detail: "ids array is required unless applyAll is true" });
    }

    const artistId = typeof body.artistId === "string" ? body.artistId.trim() : undefined;
    const albumId = typeof body.albumId === "string" ? body.albumId.trim() : undefined;
    const editionId = body.editionId != null ? String(body.editionId).trim() : undefined;
    const releaseMbid = typeof body.releaseMbid === "string" ? body.releaseMbid.trim() : undefined;
    if (body.artistIds !== undefined && !Array.isArray(body.artistIds)) {
      return res.status(400).json({ detail: "artistIds must be an array" });
    }
    const rawArtistIds = Array.isArray(body.artistIds) ? body.artistIds : [];
    if (rawArtistIds.length > 5000 || rawArtistIds.some((id) => typeof id !== "string" || !id.trim())) {
      return res.status(400).json({ detail: "artistIds must contain 1 to 5000 non-empty identifiers" });
    }
    const artistIds = Array.from(new Set([
      ...rawArtistIds.map((id) => String(id).trim()),
      ...(artistId ? [artistId] : []),
    ]));
    const normalizedIds = parseFileSelectionIds(ids);
    if (!applyAll && !normalizedIds) return res.status(400).json({ detail: "ids are required unless applyAll is true" });
    const isArtistWideRetag = applyAll
      && artistIds.length > 0
      && !albumId
      && !editionId
      && !releaseMbid
      && (!normalizedIds || normalizedIds.length === 0);
    if (applyAll && (!normalizedIds || normalizedIds.length === 0) && !albumId && !editionId && !releaseMbid && artistIds.length === 0) {
      return res.status(400).json({ detail: "artistId, artistIds, albumId, or editionId is required when applyAll is true" });
    }
    if ((albumId || editionId || releaseMbid) && artistIds.length > 0) {
      return res.status(400).json({ detail: "Pass an artist scope or an album/edition scope, not both" });
    }
    const refId = isArtistWideRetag
      ? (artistIds.length === 1 ? artistIds[0] : `retag-artists:${JSON.stringify(artistIds)}`)
      : `retag-files:${JSON.stringify(applyAll
        ? { artistId: artistId || null, albumId: albumId || null, editionId: editionId || null, releaseMbid: releaseMbid || null }
        : { ids: normalizedIds || [] })}`;

    const commandId = await withSqliteWriteGate(
      () => isArtistWideRetag
        ? CommandQueueManager.push(CommandNames.RetagArtist, {
          artistId: artistIds.length === 1 ? artistIds[0] : undefined,
          artistIds,
        }, refId, CommandPriority.Interactive, CommandTrigger.Manual)
        : CommandQueueManager.push(CommandNames.RetagFiles, {
          ids: normalizedIds,
          applyAll,
          artistId,
          albumId,
          editionId,
          releaseMbid,
        }, refId, CommandPriority.Interactive, CommandTrigger.Manual),
     "route:retag");

    res.json({
      success: true,
      queued: commandId !== -1,
      commandId,
      message: "Retag task queued",
    });
  } catch (error: any) {
    const message = error instanceof Error ? error.message : "Retag failed";
    const status = isRequestValidationError(error) || /enable fingerprinting|enable imported audio tag correction|replaygain/i.test(message) ? 400 : 500;
    res.status(status).json({ detail: message });
  }
});

/**
 * Queue a Lidarr-style strip-tags job (remove embedded tags; no rewrite).
 * Scope by ids, or applyAll with artistId / albumId.
 */
router.post("/strip", async (req, res) => {
  try {
    const ids = (req.body as any)?.ids as number[] | undefined;
    const applyAll = (req.body as any)?.applyAll === true;
    const artistId = (req.body as any)?.artistId as string | undefined;
    const albumId = (req.body as any)?.albumId as string | undefined;
    const editionId = (req.body as any)?.editionId != null ? String((req.body as any).editionId).trim() : undefined;
    const releaseMbid = typeof (req.body as any)?.releaseMbid === "string" ? (req.body as any).releaseMbid.trim() : undefined;
    const normalizedIds = parseFileSelectionIds(ids);

    if ((!normalizedIds || normalizedIds.length === 0) && !applyAll) {
      return res.status(400).json({ detail: "ids array is required unless applyAll is true" });
    }
    if (applyAll && !artistId && !albumId && !editionId && !releaseMbid) {
      return res.status(400).json({ detail: "artistId, albumId, or editionId is required when applyAll is true" });
    }

    const refId = `strip-tags:${JSON.stringify(applyAll
      ? { artistId: artistId || null, albumId: albumId || null, editionId: editionId || null, releaseMbid: releaseMbid || null }
      : { ids: normalizedIds || [] })}`;

    const commandId = await withSqliteWriteGate(
      () => CommandQueueManager.push(CommandNames.RetagFiles, {
        ids: normalizedIds,
        applyAll,
        artistId,
        albumId,
        editionId,
        releaseMbid,
        stripOnly: true,
      }, refId, CommandPriority.Interactive, CommandTrigger.Manual),
     "route:retag");

    res.json({
      success: true,
      queued: commandId !== -1,
      commandId,
      message: "Strip tags task queued",
    });
  } catch (error: any) {
    const message = error instanceof Error ? error.message : "Strip tags failed";
    res.status(isRequestValidationError(error) ? 400 : 500).json({ detail: message });
  }
});

router.get("/derivative-sources", (_req, res) => {
  try {
    const items = listDerivativeSourceFiles(db);
    res.json({ items, total: items.length });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

export default router;
