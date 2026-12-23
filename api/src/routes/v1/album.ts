import { Router } from "express";
import { runRead } from "../../services/database/read-workers.js";
import { ensureAlbumInCatalog, fetchMissingAlbumReview } from "../../services/metadata/album-hydration.js";
import { AlbumQueryService } from "../../services/music/album-query-service.js";
import { AlbumCommandService } from "../../services/music/album-command-service.js";
import {
  deletionScopeFromRequest,
  scopeToOptions,
} from "../../services/mediafiles/library-deletion-scope.js";
import { deleteReleaseGroupLibraryFiles } from "../../services/mediafiles/library-file-delete-service.js";
import { LibraryReleaseSelectionService } from "../../services/music/library-release-selection-service.js";
import { getAlbumAssociatedVideos } from "../../services/music/video-query-service.js";
import { db, isSqliteBusyError, type SyncWriteWork, withSqliteWriteGate } from "../../database.js";
import {
  getObjectBody,
  getOptionalBoolean,
  getOptionalInteger,
  getOptionalString,
  getRequiredIdentifier,
  getRequiredInteger,
  isRequestValidationError,
  rejectUnknownKeys,
  RequestValidationError,
  parseBoundedQueryInteger,
} from "../../utils/request-validation.js";

const router = Router();

/** Same yield-and-retry budget as rename/retag enqueue: main-thread writes fail fast on SQLITE_BUSY. */
function runAlbumUserWrite<T>(operation: SyncWriteWork<T>): Promise<T> {
  return withSqliteWriteGate(operation, "route:v1:album");
}

export function albumMutationHttpStatus(error: unknown): number {
  if (isRequestValidationError(error)) return 400;
  const status = (error as { status?: number } | undefined)?.status;
  if (status === 409 || status === 404) return status;
  if (isSqliteBusyError(error)) return 503;
  return status && status >= 400 && status < 600 ? status : 500;
}

/**
 * Exclusive ("use only this") is the default, matching a normal click. Additive
 * is the deliberate Ctrl/Cmd-click or the explicit "Monitor alongside current
 * editions" control.
 */
function parseSelectionMode(
  body: Record<string, unknown>,
): "exclusive" | "additive" | undefined {
  const mode = body.mode;
  if (mode === undefined || mode === null) return undefined;
  if (mode !== "exclusive" && mode !== "additive") {
    throw new RequestValidationError('mode must be "exclusive" or "additive"');
  }
  return mode;
}

/**
 * Which Libraries an Album command touches. Never inferred.
 *
 * Monitoring an Album in Stereo says nothing about Spatial, and the Video
 * Library is not an audio Library at all. A caller therefore names one Library,
 * or says `allLibraries` and means every audio Library on purpose.
 */
function parseAlbumLibraryScope(
  body: Record<string, unknown>,
): { kind: "library"; libraryId: number } | { kind: "all-audio-libraries" } {
  const libraryId = getOptionalInteger(body, "libraryId");
  const allLibraries = getOptionalBoolean(body, "allLibraries");
  if (libraryId != null && allLibraries === true) {
    throw new RequestValidationError('Pass either "libraryId" or "allLibraries", not both');
  }
  if (libraryId != null) return { kind: "library", libraryId };
  if (allLibraries === true) return { kind: "all-audio-libraries" };
  throw new RequestValidationError(
    'A library scope is required: pass "libraryId" for one library, or "allLibraries": true to apply to every audio library',
  );
}

const TRUE_QUERY_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_QUERY_VALUES = new Set(["0", "false", "no", "off"]);

function parseOptionalQueryBoolean(value: unknown): boolean | undefined {
  if (Array.isArray(value)) {
    return parseOptionalQueryBoolean(value[0]);
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (TRUE_QUERY_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_QUERY_VALUES.has(normalized)) {
    return false;
  }

  return undefined;
}

// MusicBrainz release-group album routes. provider IDs are handled as selected
// offers by command/download services, not as catalog identity.
router.get("/", async (req, res) => {
  try {
    const monitoredFilter = parseOptionalQueryBoolean(req.query.monitored);
    const downloadedFilter = parseOptionalQueryBoolean(req.query.downloaded);
    const lockedFilter = parseOptionalQueryBoolean(req.query.locked);

    res.json(await runRead("albums", {
      limit: parseBoundedQueryInteger(req.query.limit, 50, { min: 1, max: 200 }),
      offset: parseBoundedQueryInteger(req.query.offset, 0),
      search: req.query.search as string | undefined,
      monitored: monitoredFilter,
      downloaded: downloadedFilter,
      locked: lockedFilter,
      libraryFilter: req.query.library_filter as string | undefined,
      provider: req.query.provider as string | undefined,
      qualityTier: req.query.quality_tier as string | undefined,
      sort: req.query.sort as string | undefined,
      dir: req.query.dir as string | undefined,
    }));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/:albumId", async (req, res) => {
  try {
    const albumId = req.params.albumId;
    await ensureAlbumInCatalog(albumId);
    const album = AlbumQueryService.getAlbum(albumId);

    if (!album) {
      return res.status(404).json({ detail: "Album not found" });
    }

    res.json(album);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/:albumId/page", async (req, res) => {
  try {
    const albumId = req.params.albumId;
    await ensureAlbumInCatalog(albumId);
    const albumPage = await runRead("albumPage", albumId);

    if (!albumPage) {
      return res.status(404).json({ detail: "Album not found" });
    }

    res.json(albumPage);
    void fetchMissingAlbumReview(albumId);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/:albumId/tracks", async (req, res) => {
  try {
    const albumId = req.params.albumId;
    await ensureAlbumInCatalog(albumId);
    res.json(AlbumQueryService.getAlbumTracks(albumId));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

/**
 * The complete canonical track list of one Edition of this Album.
 *
 * The page payload carries a single list, for the representative Edition. When
 * an Album is monitored as several Editions whose canonical recordings do not
 * nest, the track-list tab strip needs one list per Edition, and this is how it
 * asks for the others.
 */
router.get("/:albumId/editions/:editionId/tracks", async (req, res) => {
  try {
    const editionId = Number.parseInt(req.params.editionId, 10);
    if (!Number.isInteger(editionId) || editionId <= 0) {
      return res.status(400).json({ detail: "editionId must be a positive integer" });
    }
    res.json(AlbumQueryService.getEditionTracks(req.params.albumId, editionId));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

/**
 * The videos one Edition of this Album should show.
 *
 * Association is derived and many-to-many — a video belongs on every Edition
 * that carries it as a Track, or carries a Track for the exact audio Recording
 * it is a video of. The response reports each video's single physical placement
 * alongside it; it never uses placement to decide what to show.
 */
router.get("/:albumId/editions/:editionId/videos", (req, res) => {
  try {
    const editionId = Number.parseInt(req.params.editionId, 10);
    if (!Number.isInteger(editionId) || editionId <= 0) {
      return res.status(400).json({ detail: "editionId must be a positive integer" });
    }
    res.json(getAlbumAssociatedVideos(req.params.albumId, editionId));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/:albumId/monitor", async (req, res) => {
  try {
    const albumId = req.params.albumId;
    const body = getObjectBody(req.body);
    rejectUnknownKeys(body, ["monitored", "libraryId", "allLibraries"], "Album monitor");
    const monitored = getOptionalBoolean(body, "monitored") ?? true;
    const scope = parseAlbumLibraryScope(body);
    const result = await AlbumCommandService.setAlbumMonitored(albumId, monitored, scope);

    if (result.status === 404) {
      return res.status(404).json({ detail: "Album not found" });
    }

    const { status, ...responseBody } = result;
    res.status(status || 200).json(responseBody);
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

// Get MusicBrainz releases belonging to the release group.
router.get("/:albumId/versions", async (req, res) => {
  try {
    await ensureAlbumInCatalog(req.params.albumId);
    res.json(AlbumQueryService.getAlbumVersions(req.params.albumId));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/:albumId/library-availability", async (req, res) => {
  try {
    await ensureAlbumInCatalog(req.params.albumId);
    res.json(new LibraryReleaseSelectionService(db).getAvailability(req.params.albumId));
  } catch (error: any) {
    const status = String(error?.message || "").startsWith("Unknown release group") ? 404 : 500;
    res.status(status).json({ detail: error.message });
  }
});

router.patch("/:albumId/libraries/:libraryId/selection", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    rejectUnknownKeys(
      body,
      ["editionId", "providerEditionMatchId", "mode"],
      "Library release selection",
    );
    res.json(await runAlbumUserWrite(() => new LibraryReleaseSelectionService(db).selectRelease({
      releaseGroupMbid: req.params.albumId,
      libraryId: Number.parseInt(req.params.libraryId, 10),
      editionId: getRequiredInteger(body, "editionId"),
      providerEditionMatchId: getOptionalInteger(body, "providerEditionMatchId"),
      mode: parseSelectionMode(body),
    })));
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

/**
 * Stop monitoring one Edition in one Library. Deletes on-disk files only when
 * Settings → Remove unmonitored files is on (including duplicate extras in that
 * edition folder). Explicit Delete files remains the path when that setting is off.
 */
router.delete("/:albumId/libraries/:libraryId/selection/:editionId", async (req, res) => {
  try {
    res.json(await runAlbumUserWrite(() => new LibraryReleaseSelectionService(db).removeEdition({
      releaseGroupMbid: req.params.albumId,
      libraryId: Number.parseInt(req.params.libraryId, 10),
      editionId: Number.parseInt(req.params.editionId, 10),
    })));
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

/** Make an already-monitored Edition the Primary one for its Album. */
router.patch("/:albumId/libraries/:libraryId/representative", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    rejectUnknownKeys(body, ["editionId"], "Representative edition");
    res.json(await runAlbumUserWrite(() => new LibraryReleaseSelectionService(db).makeRepresentative({
      releaseGroupMbid: req.params.albumId,
      libraryId: Number.parseInt(req.params.libraryId, 10),
      editionId: getRequiredInteger(body, "editionId"),
    })));
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.post("/", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    const albumId = getRequiredIdentifier(body, "id");
    const slot = getOptionalString(body, "slot");
    const shouldDownload = body.download !== undefined
      ? Boolean(body.download)
      : true;
    rejectUnknownKeys(body, ["id", "download", "slot"], "Album add");

    const result = await AlbumCommandService.addAlbum(albumId, shouldDownload, slot);

    if (result.status === 404) {
      return res.status(404).json({ detail: result.message || "Album not found" });
    }
    if (result.status && result.status >= 400) {
      return res.status(result.status).json({ detail: result.message || "Album request failed" });
    }

    const { status, message, ...body2 } = result;
    res.status(status || 200).json(body2);
  } catch (error: any) {
    console.error(`[Albums] Failed to add album:`, error);
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.post("/decision/unlock-all", async (_req, res) => {
  try {
    const result = await runAlbumUserWrite(() => AlbumCommandService.unlockAllAlbums());
    res.status(200).json(result);
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.post("/:albumId/decision/automatic", async (req, res) => {
  try {
    const result = await AlbumCommandService.revertAlbumToAutomatic(req.params.albumId);
    if (result.status === 404) {
      return res.status(404).json({ detail: result.message || "Album not found" });
    }
    res.status(200).json({ success: true });
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.patch("/:albumId", async (req, res) => {
  try {
    const albumId = req.params.albumId;
    const body = getObjectBody(req.body);
    rejectUnknownKeys(
      body,
      ["monitored", "monitored_lock", "libraryId", "allLibraries"],
      "Album update",
    );
    const monitored = getOptionalBoolean(body, "monitored");
    const monitoredLock = getOptionalBoolean(body, "monitored_lock");
    if (monitored === undefined && monitoredLock === undefined) {
      return res.status(200).json({ success: true });
    }
    const scope = parseAlbumLibraryScope(body);

    const result = await runAlbumUserWrite(() =>
      AlbumCommandService.updateAlbum(albumId, monitored, monitoredLock, scope),
    );

    if (result.status === 404 || result.status === 409) {
      return res.status(result.status).json({ detail: result.message || "Album not found" });
    }

    const { status, message, ...body2 } = result;
    res.status(status || 200).json(message ? { ...body2, albumId, monitored, message } : body2);
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

/**
 * Delete files for an album (Manage → Delete files).
 * Query: libraryId=N or allLibraries=true (required when several libraries are
 * configured), slot=stereo|spatial (optional), unmonitor=true (optional).
 */
router.delete("/:albumId/files", async (req, res) => {
  try {
    const albumId = req.params.albumId;
    const slotRaw = typeof req.query.slot === "string" ? req.query.slot.trim().toLowerCase() : "";
    const slot = slotRaw === "stereo" || slotRaw === "spatial" ? slotRaw : undefined;
    const unmonitor = parseOptionalQueryBoolean(req.query.unmonitor) === true;
    const scope = deletionScopeFromRequest({
      libraryId: req.query.libraryId,
      allLibraries: req.query.allLibraries,
    });
    const result = await deleteReleaseGroupLibraryFiles(albumId, {
      ...scopeToOptions(scope),
      slot,
      unmonitor,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    if (error?.status === 400) {
      return res.status(400).json({ detail: error.message });
    }
    if (error?.status === 404) {
      return res.status(404).json({ detail: error.message || "Album not found" });
    }
    console.error(`[Albums] Failed to delete album files:`, error);
    res.status(500).json({ detail: error.message });
  }
});

/**
 * Choose which persisted acquisition plan a library executes for an edition,
 * or hand the choice back to the planner.
 */
router.patch("/:albumId/libraries/:libraryId/plan", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    rejectUnknownKeys(body, ["editionId", "planKey", "automatic", "mode"], "Library plan selection");
    const service = new LibraryReleaseSelectionService(db);
    const editionId = getRequiredInteger(body, "editionId");
    const libraryId = Number.parseInt(req.params.libraryId, 10);
    const automatic = getOptionalBoolean(body, "automatic") === true;
    const planKey = getOptionalString(body, "planKey");

    if (automatic) {
      if (planKey) {
        return res.status(400).json({
          detail: "Specify either planKey or automatic, not both",
        });
      }
      return res.json(await runAlbumUserWrite(() => service.revertPlanToAutomatic({
        releaseGroupMbid: req.params.albumId,
        libraryId,
        editionId,
      })));
    }
    if (!planKey) {
      return res.status(400).json({ detail: "planKey is required unless automatic is true" });
    }
    res.json(await runAlbumUserWrite(() => service.choosePlan({
      releaseGroupMbid: req.params.albumId,
      libraryId,
      editionId,
      planKey,
      mode: parseSelectionMode(body),
    })));
  } catch (error: any) {
    res.status(albumMutationHttpStatus(error)).json({ detail: error.message });
  }
});

export default router;
