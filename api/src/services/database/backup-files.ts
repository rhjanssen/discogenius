import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { BackupContract } from "../../contracts/backups.js";
import { CONFIG_DIR } from "../config/bootstrap.js";

export const BACKUPS_DIR = path.join(CONFIG_DIR, "Backups");
export const BACKUP_NAME = /^discogenius_backup_[A-Za-z0-9._-]+\.db$/;
export const PARTIAL_BACKUP_NAME = /\.db\.partial(?:-journal|-wal|-shm)?$/;

export const newBackupPath = () =>
  path.join(BACKUPS_DIR, `discogenius_backup_${new Date().toISOString().replace(/[:.]/g, "-")}.db`);

/** The path of an existing backup, or null for any other name. */
export function backupFile(name: string): string | null {
  const filePath = path.join(BACKUPS_DIR, name);
  return BACKUP_NAME.test(name) && fs.existsSync(filePath) ? filePath : null;
}

/** Non-blocking backup lookup for request handlers. Returns null for invalid or missing backups. */
export async function backupFileAsync(name: string): Promise<string | null> {
  if (!BACKUP_NAME.test(name)) return null;
  const filePath = path.join(BACKUPS_DIR, name);
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? filePath : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Non-blocking backup listing for request handlers. Newest first. */
export async function listBackupsAsync(): Promise<BackupContract[]> {
  let names: string[];
  try {
    names = await fsp.readdir(BACKUPS_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const matched = names.filter((name) => BACKUP_NAME.test(name)).sort().reverse();
  const results = await Promise.all(
    matched.map(async (name): Promise<BackupContract | null> => {
      try {
        const stat = await fsp.stat(path.join(BACKUPS_DIR, name));
        return stat.isFile() ? { name, size: stat.size, time: stat.mtime.toISOString() } : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    }),
  );
  return results.filter((entry): entry is BackupContract => entry !== null);
}
