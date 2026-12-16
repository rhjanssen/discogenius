import fs from "node:fs";
import { db, withSqliteWriteGate } from "../database.js";
import path from "node:path";
import { Router } from "express";
import { HEALTH_SNAPSHOT_MAX_AGE_MS, getRecentHealthDiagnosticsSnapshot } from "../services/commands/health.js";
import { executeDatabaseBackup } from "../services/commands/runtime-maintenance.js";
import { CONFIG_DIR } from "../services/config/config.js";
import { UnmappedFileRepository } from "../repositories/mediafiles/UnmappedFileRepository.js";
import type { NavBadgesContract } from "../contracts/system-status.js";
import { ProviderArtistIdentityService } from "../services/metadata/provider-artist-identity-service.js";
import {
  applyManualArtistMatch,
  ignoreProviderArtist,
  listManualMatchCandidates,
} from "../services/metadata/provider-artist-manual-match.js";

const router = Router();

type UnmatchedArtistsSummary = {
  unmatchedArtistTotal: number;
  unmatchedArtists: ReturnType<typeof ProviderArtistIdentityService.listUnmatched>;
};
let recentUnmatched: { collectedAt: number; imports: UnmatchedArtistsSummary } | null = null;

/** The anti-join over every provider artist is too heavy to repeat on each status poll. */
function unmatchedArtistsSummary(now = Date.now()): UnmatchedArtistsSummary {
  if (!recentUnmatched || now - recentUnmatched.collectedAt >= HEALTH_SNAPSHOT_MAX_AGE_MS || now < recentUnmatched.collectedAt) {
    recentUnmatched = {
      collectedAt: now,
      imports: {
        unmatchedArtistTotal: ProviderArtistIdentityService.countUnmatched(),
        unmatchedArtists: ProviderArtistIdentityService.listUnmatched({ limit: 50, offset: 0 }),
      },
    };
  }
  return recentUnmatched.imports;
}

router.get("/", (_req, res) => {
  try {
    // Import counts stay off the diagnostic snapshot. GET /health is liveness
    // (HTTP 200, status "ok") and must not run catalog queries. Provider auth
    // on that snapshot is a warning, never unhealthy.
    res.json({
      ...getRecentHealthDiagnosticsSnapshot(),
      imports: unmatchedArtistsSummary(),
    });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

// Nav badge counters. Polled by the shell, so it reuses the cached health
// snapshot and one COUNT; never the full status overview.
router.get("/badges", (_req, res) => {
  try {
    const badges: NavBadgesContract = {
      health: getRecentHealthDiagnosticsSnapshot().status,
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
    recentUnmatched = null;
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
    recentUnmatched = null;
    res.json(result);
  } catch (error: any) {
    res.status(error?.message?.startsWith("Unknown or already matched") ? 404 : 500).json({ detail: error.message });
  }
});

const backupFilePattern = /^discogenius_backup_[A-Za-z0-9._-]+\.db$/;

function resolveBackupFile(fileNameValue: unknown): { fileName: string; filePath: string } | null {
  const fileName = path.basename(String(fileNameValue));
  if (!backupFilePattern.test(fileName)) {
    return null;
  }
  return { fileName, filePath: path.join(CONFIG_DIR, "Backups", fileName) };
}

// Backup endpoints (matching Lidarr's list/create/download/delete workflow).
router.get("/backups", (_req, res) => {
  try {
    const backupsDir = path.join(CONFIG_DIR, "Backups");
    if (!fs.existsSync(backupsDir)) {
      return res.json([]);
    }
    const files = fs.readdirSync(backupsDir)
      .filter((fileName) => backupFilePattern.test(fileName))
      .map((fileName) => {
        const filePath = path.join(backupsDir, fileName);
        const stat = fs.statSync(filePath);
        return {
          name: fileName,
          size: stat.size,
          time: stat.mtime.toISOString(),
        };
      })
      .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());

    res.json(files);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.post("/backups", async (_req, res) => {
  try {
    const result = await executeDatabaseBackup();
    res.json({
      success: true,
      fileName: path.basename(result.backupPath),
      backupPath: result.backupPath,
      prunedCount: result.prunedCount,
    });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.get("/backups/:fileName/download", (req, res) => {
  try {
    const backupFile = resolveBackupFile(req.params.fileName);
    if (!backupFile || !fs.existsSync(backupFile.filePath)) {
      return res.status(404).json({ detail: "Backup file not found" });
    }
    res.download(backupFile.filePath, backupFile.fileName);
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

router.delete("/backups/:fileName", (req, res) => {
  try {
    const backupFile = resolveBackupFile(req.params.fileName);
    if (!backupFile || !fs.existsSync(backupFile.filePath)) {
      return res.status(404).json({ detail: "Backup file not found" });
    }
    fs.rmSync(backupFile.filePath, { force: true });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ detail: error.message });
  }
});

export default router;
