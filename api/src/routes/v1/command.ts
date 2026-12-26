import { Router } from "express";
import { isSqliteBusyError, type SyncWriteWork, withSqliteWriteGate } from "../../database.js";
import { mapJob } from "../../services/commands/command-history.js";
import { runRead } from "../../services/database/read-workers.js";
import { CommandQueueManager } from "../../services/commands/command-queue-manager.js";
import { DOWNLOAD_OR_IMPORT_COMMAND_NAMES, isCommandName, type CommandName } from "../../services/commands/command-names.js";
import { runCommandByName } from "../../services/commands/system-task-service.js";
import { getObjectBody, getRequiredString, isRequestValidationError } from "../../utils/request-validation.js";
import { cancelNonDownloadCommand } from "../../services/commands/command-control-service.js";
import { downloadProcessor } from "../../services/download/download-processor.js";

const router = Router();

function runCommandUserWrite<T>(operation: SyncWriteWork<T>): Promise<T> {
  return withSqliteWriteGate(operation, "route:v1:command");
}

function commandMutationHttpStatus(error: unknown): number {
  if (isRequestValidationError(error)) return 400;
  if (isSqliteBusyError(error)) return 503;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 600) return status;
  return 500;
}

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseCsvList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  return String(raw).split(",").map((part) => part.trim()).filter(Boolean);
}

router.get("/", async (req, res) => {
  try {
    // Query queued/started directly. `all("%","%",200)` sorted by created_at
    // DESC, so a burst of finished history hid the live backlog (321
    // RefreshArtist rows vanished behind the newest 200 cancelled/completed).
    const requestedTypes = parseCsvList(req.query.type);
    const types = requestedTypes.length > 0 ? requestedTypes.filter(isCommandName) : undefined;
    const requestedStatuses = parseCsvList(req.query.status).map((value) => value.toLowerCase());
    const liveStatuses: Array<"queued" | "started"> = requestedStatuses.length > 0
      ? requestedStatuses.filter((value): value is "queued" | "started" => value === "queued" || value === "started")
      : ["queued", "started"];
    const liveLimit = parseBoundedInt(req.query.liveLimit, 200, 0, 1000);
    const liveOffset = parseBoundedInt(req.query.liveOffset, 0, 0, Number.MAX_SAFE_INTEGER);
    const liveFilters = { types: types as CommandName[] | undefined, statuses: liveStatuses };
    const liveTotal = CommandQueueManager.countLive(liveFilters);
    res.setHeader?.("X-Live-Total-Count", String(liveTotal));

    const active = CommandQueueManager.listLive(liveLimit, liveOffset, liveFilters)
      .map((job) => mapJob(job));

    const wantsOnlyLive = requestedStatuses.length > 0
      && requestedStatuses.every((value) => value === "queued" || value === "started");
    const historyLimit = parseBoundedInt(req.query.limit, 50, 0, 1000);
    const historyOffset = parseBoundedInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const history = (wantsOnlyLive || historyLimit === 0 || types !== undefined)
      ? []
      : await runRead("commandHistory", historyLimit, historyOffset);

    res.json([...active, ...history]);
  } catch (error: any) {
    res.status(commandMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.get("/:id", (req, res) => {
  try {
    const commandId = parseInt(req.params.id, 10);
    if (Number.isNaN(commandId)) {
      return res.status(400).json({ detail: "Invalid command id" });
    }

    const job = CommandQueueManager.get(commandId);
    if (!job) {
      return res.status(404).json({ detail: "Command not found" });
    }

    res.json(mapJob(job));
  } catch (error: any) {
    res.status(commandMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.post("/", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    const commandId = await runCommandUserWrite(
      () => runCommandByName(getRequiredString(body, "name")),
    );
    if (commandId === -1) {
      return res.status(400).json({ detail: "Unsupported command name" });
    }

    const job = CommandQueueManager.get(commandId);
    res.status(201).json(job ? mapJob(job) : { id: commandId });
  } catch (error: any) {
    res.status(commandMutationHttpStatus(error)).json({ detail: error.message });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const commandId = parseInt(req.params.id, 10);
    if (Number.isNaN(commandId)) {
      return res.status(400).json({ detail: "Invalid command id" });
    }

    const job = CommandQueueManager.get(commandId);
    if (job && (DOWNLOAD_OR_IMPORT_COMMAND_NAMES as readonly string[]).includes(job.name)) {
      await downloadProcessor.cancelJob(commandId);
      const afterCancel = CommandQueueManager.get(commandId);
      if (afterCancel?.status === "started") {
        if (afterCancel.payload?.importCancellationRequested) {
          return res.status(202).json({
            success: true,
            cancellationRequested: true,
            status: afterCancel.status,
          });
        }
        return res.status(503).json({
          detail: "Download command could not be cancelled while worker is busy or restarting; try again shortly",
        });
      }
      return res.json({ success: true, status: afterCancel?.status ?? "cancelled" });
    }

    await cancelNonDownloadCommand(commandId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(commandMutationHttpStatus(error)).json({ detail: error.message });
  }
});

export default router;



