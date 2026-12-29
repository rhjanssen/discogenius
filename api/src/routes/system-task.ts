import { Router } from "express";
import { withSqliteWriteGate } from "../database.js";
import { getObjectBody, getOptionalBoolean, getOptionalInteger, isRequestValidationError, rejectUnknownKeys } from "../utils/request-validation.js";
import { pauseBackgroundWork, resumeBackgroundWork } from "../services/commands/command-control-service.js";
import { isBackgroundWorkPaused } from "../services/commands/runtime-control.js";
import { getSystemTask, listSystemTasks, runSystemTask, updateSystemTaskSchedule } from "../services/commands/system-task-service.js";

const router = Router();

router.get("/", (_req, res) => {
  try {
    res.json(listSystemTasks());
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/control", (_req, res) => {
  try {
    res.json({ isPaused: isBackgroundWorkPaused() });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.put("/control", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    rejectUnknownKeys(body, ["isPaused"]);
    const isPaused = getOptionalBoolean(body, "isPaused");
    if (isPaused === undefined) return res.status(400).json({ detail: "isPaused is required" });
    await (isPaused ? pauseBackgroundWork() : resumeBackgroundWork());
    res.json({ isPaused });
  } catch (error: any) {
    if (isRequestValidationError(error)) return res.status(400).json({ detail: error.message });
    res.status(500).json({ detail: error.message });
  }
});

router.get("/:id", (req, res) => {
  try {
    const task = getSystemTask(req.params.id);
    if (!task) {
      return res.status(404).json({ detail: "Task not found" });
    }

    res.json(task);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.patch("/:id", async (req, res) => {
  try {
    const body = getObjectBody(req.body);
    rejectUnknownKeys(body, ["enabled", "intervalMinutes"]);
    const enabled = getOptionalBoolean(body, "enabled");
    const intervalMinutes = getOptionalInteger(body, "intervalMinutes");

    if (enabled === undefined && intervalMinutes === undefined) {
      return res.status(400).json({ detail: "At least one update field is required" });
    }

    if (intervalMinutes !== undefined && intervalMinutes < 1) {
      return res.status(400).json({ detail: "intervalMinutes must be at least 1" });
    }

    const updated = await withSqliteWriteGate(
      () => updateSystemTaskSchedule(req.params.id, { enabled, intervalMinutes }),
      "system-task:update-schedule",
    );
    res.json(updated);
  } catch (error: any) {
    if (isRequestValidationError(error)) {
      return res.status(400).json({ detail: error.message });
    }
    if (error.message?.includes("does not have editable schedule settings")) {
      return res.status(400).json({ detail: error.message });
    }
    if (error.message?.includes("Unknown system task")) {
      return res.status(404).json({ detail: "Task not found" });
    }
    res.status(500).json({ detail: error.message });
  }
});

router.post("/:id/run", async (req, res) => {
  try {
    const commandId = await withSqliteWriteGate(
      () => runSystemTask(req.params.id),
      "system-task:run",
    );
    if (commandId === -1) {
      return res.status(404).json({ detail: "Task not found" });
    }

    res.status(201).json({ id: commandId });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

export default router;
