import fs from "node:fs";
import path from "node:path";

import type { BackupContract } from "../../contracts/backups.js";
import { CONFIG_DIR } from "../config/bootstrap.js";

export const BACKUPS_DIR = path.join(CONFIG_DIR, "Backups");
const BACKUP_NAME = /^discogenius_backup_[A-Za-z0-9._-]+\.db$/;

export const newBackupPath = () =>
  path.join(BACKUPS_DIR, `discogenius_backup_${new Date().toISOString().replace(/[:.]/g, "-")}.db`);

/** The path of an existing backup, or null for any other name. */
export function backupFile(name: string): string | null {
  const filePath = path.join(BACKUPS_DIR, name);
  return BACKUP_NAME.test(name) && fs.existsSync(filePath) ? filePath : null;
}

/** Newest first. The names carry the time. */
export function listBackups(): BackupContract[] {
  if (!fs.existsSync(BACKUPS_DIR)) return [];
  return fs.readdirSync(BACKUPS_DIR)
    .filter((name) => BACKUP_NAME.test(name))
    .sort().reverse()
    .map((name) => {
      const stat = fs.statSync(path.join(BACKUPS_DIR, name));
      return { name, size: stat.size, time: stat.mtime.toISOString() };
    });
}
