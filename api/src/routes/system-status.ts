import fs from "node:fs";
import { db, withSqliteWriteGate } from "../database.js";
import path from "node:path";
import { Router } from "express";
import { HEALTH_SNAPSHOT_MAX_AGE_MS, getLatestHealthDiagnosticsSnapshot, getRecentHealthDiagnosticsSnapshot } from "../services/commands/health.js";
import { queueBackupDatabase } from "../services/commands/scheduler.js";
import { CommandNames } from "../services/commands/command-names.js";
import { hasActiveTask } from "../services/commands/task-state.js";
import { BACKUPS_DIR, backupFileAsync, listBackupsAsync } from "../services/database/backup-files.js";
import { getBackupRetention } from "../services/database/database-backup.js";
import { cancelRestore, getRestoreRequest, requestRestore } from "../services/database/database-restore.js";
import { clearStorageUsageCache, getStorageUsage } from "../services/system/storage-usage.js";
import type { BackupsContract } from "../contracts/backups.js";
import { UnmappedFileRepository } from "../services/mediafiles/unmapped-file-repository.js";
import type { NavBadgesContract } from "../contracts/system-status.js";
import { runRead } from "../services/database/read-workers.js";
import { SharedRead } from "../utils/shared-read.js";
import {
  applyManualArtistMatch,
  ignoreProviderArtist,
  listManualMatchCandidates,
} from "../services/metadata/provider-artist-manual-match.js";

const router = Router();
const SQLITE_WRITE_LOCK_TOP_LABELS = 25;

type HealthSnapshot = Awaited<ReturnType<typeof getRecentHealthDiagnosticsSnapshot>>;

function capWriteLockLabels(health: HealthSnapshot, verbose: boolean): HealthSnapshot {
  const commands = health.runtime?.commands;
  const writeLock = commands?.sqliteWriteLock;
  if (verbose || !commands || !writeLock || writeLock.byLabel.length <= SQLITE_WRITE_LOCK_TOP_LABELS) {
    return health;
  }
  const byLabel = [...writeLock.byLabel]
    .sort((left, right) => right.totalHoldMs - left.totalHoldMs)
    .slice(0, SQLITE_WRITE_LOCK_TOP_LABELS);
  return {
    ...health,
    runtime: {
      ...health.runtime,
      commands: {
        ...commands,
        sqliteWriteLock: { ...writeLock, byLabel },
      },
    },
  };
}

/** The anti-join over every provider artist is too heavy to repeat on each status poll. */
const unmatchedArtists = new SharedRead(HEALTH_SNAPSHOT_MAX_AGE_MS, () => runRead("unmatchedArtists"));

router.get("/", async (req, res) => {
  try {
    // Import counts stay off the diagnostic snapshot. GET /health is liveness
    // (HTTP 200, status "ok") and must not run catalog queries. Provider auth
    // on that snapshot is a warning, never unhealthy.
    const [health, imports] = await Promise.all([getRecentHealthDiagnosticsSnapshot(), unmatchedArtists.get()]);
    res.json({ ...capWriteLockLabels(health, req.query.verbose === "1"), imports });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

// Nav badge counters. Polled by the shell, so it reuses the cached health
// snapshot and one COUNT; never the full status overview.
router.get("/badges", async (_req, res) => {
  try {
    const badges: NavBadgesContract = {
      health: (await getLatestHealthDiagnosticsSnapshot()).status,
      unmappedFiles: new UnmappedFileRepository(db).count(),
    };
    res.json(badges);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

// Manual remediation for unmatched provider-import artists (the rows the GET
// above lists): ranked MusicBrainz candidates with evidence, apply a match, or
// hide an entry that has nothing to match.
router.get("/unmatched-artists/:provider/:providerId/candidates", async (req, res) => {
  try {
    res.json(await listManualMatchCandidates(String(req.params.provider), String(req.params.providerId)));
  } catch (error: any) {
    res.status(error?.message?.startsWith("Unknown provider artist") ? 404 : 500).json({ detail: error.message });
  }
});

router.post("/unmatched-artists/:provider/:providerId/match", async (req, res) => {
  try {
    const mbid = String((req.body as Record<string, unknown> | undefined)?.mbid || "").trim();
    if (!mbid) {
      return res.status(400).json({ detail: "mbid is required" });
    }
    const result = await applyManualArtistMatch(String(req.params.provider), String(req.params.providerId), mbid);
    unmatchedArtists.clear();
    res.json(result);
  } catch (error: any) {
    const message = String(error?.message || "Failed to apply match");
    const status = message.startsWith("Unknown provider artist") ? 404
      : message.startsWith("Not a valid MusicBrainz") ? 400
        : 500;
    res.status(status).json({ detail: message });
  }
});

router.post("/unmatched-artists/:provider/:providerId/ignore", async (req, res) => {
  try {
    const result = await withSqliteWriteGate(() => ignoreProviderArtist(String(req.params.provider), String(req.params.providerId)), "route:system-status");
    unmatchedArtists.clear();
    res.json(result);
  } catch (error: any) {
    res.status(error?.message?.startsWith("Unknown or already matched") ? 404 : 500).json({ detail: error.message });
  }
});

router.get("/storage", async (req, res) => {
  try {
    res.json(await getStorageUsage({ refresh: req.query.refresh === "1" }));
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/backups", async (_req, res) => {
  try {
    const retention = getBackupRetention();
    const backups: BackupsContract = {
      backups: await listBackupsAsync(),
      folder: BACKUPS_DIR,
      kept: retention.count,
      retentionDays: retention.days,
      running: hasActiveTask(CommandNames.BackupDatabase),
      restore: getRestoreRequest(),
    };
    res.json(backups);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/backups", (_req, res) => {
  res.status(202).json({ commandId: queueBackupDatabase() });
});

router.delete("/backups/restore", (_req, res) => {
  cancelRestore();
  res.json({ success: true });
});

router.param("backup", async (_req, res, next, name) => {
  try {
    const filePath = await backupFileAsync(String(name));
    if (!filePath) return res.status(404).json({ detail: "Backup file not found" });
    res.locals.backupPath = filePath;
    next();
  } catch (error) {
    next(error);
  }
});

router.get("/backups/:backup/download", (_req, res) => {
  res.download(res.locals.backupPath);
});

router.post("/backups/:backup/restore", (_req, res) => {
  try {
    requestRestore(res.locals.backupPath);
    res.json({ success: true });
  } catch (error: any) {
    res.status(409).json({ detail: error.message });
  }
});

router.delete("/backups/:backup", async (_req, res) => {
  try {
    await fs.promises.rm(res.locals.backupPath, { force: true });
    if (getRestoreRequest()?.name === path.basename(res.locals.backupPath)) cancelRestore();
    clearStorageUsageCache();
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

export default router;
