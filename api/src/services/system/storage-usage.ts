import fsp from "node:fs/promises";
import path from "node:path";

import type { StorageBucketContract, StorageUsageContract } from "../../contracts/system-status.js";
import { SharedRead } from "../../utils/shared-read.js";
import { DB_PATH } from "../config/bootstrap.js";
import { BACKUPS_DIR, BACKUP_NAME, PARTIAL_BACKUP_NAME } from "../database/backup-files.js";
import { mediaCoverRoot } from "../metadata/media-cover-service.js";

const STORAGE_CACHE_TTL_MS = 5 * 60_000;
const STAT_CONCURRENCY = 16;
const YIELD_EVERY_ENTRIES = 200;
const DEFAULT_MAX_ENTRIES = 250_000;
const DEFAULT_MAX_DURATION_MS = 10_000;

const IMAGE_FILE = /^[a-z0-9_-]+\.(jpg|jpeg|png|webp|gif)$/i;
const PROXY_IMAGE_FILE = /-\d+\.(jpg|jpeg|png|webp|gif)$/i;

export interface MeasureStorageOptions {
  dbPath?: string;
  backupsDir?: string;
  mediaCoverDir?: string;
  maxEntries?: number;
  maxDurationMs?: number;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function fileSizeIfPresent(filePath: string): Promise<number> {
  try {
    const stat = await fsp.lstat(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    throw error;
  }
}

async function measureDatabase(dbPath: string): Promise<StorageUsageContract["database"]> {
  const [bytes, walBytes, shmBytes] = await Promise.all([
    fileSizeIfPresent(dbPath),
    fileSizeIfPresent(`${dbPath}-wal`),
    fileSizeIfPresent(`${dbPath}-shm`),
  ]);
  return {
    bytes,
    walBytes,
    shmBytes,
    totalBytes: bytes + walBytes + shmBytes,
  };
}

async function measureBackups(backupsDir: string): Promise<StorageUsageContract["backups"]> {
  const result = { count: 0, bytes: 0, partialCount: 0, partialBytes: 0 };
  let dir;
  try {
    dir = await fsp.opendir(backupsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return result;
    throw error;
  }

  let pending: Array<Promise<void>> = [];
  for await (const entry of dir) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const isCompleted = BACKUP_NAME.test(entry.name);
    const isPartial = !isCompleted && PARTIAL_BACKUP_NAME.test(entry.name);
    if (!isCompleted && !isPartial) continue;
    const filePath = path.join(backupsDir, entry.name);
    pending.push(
      fileSizeIfPresent(filePath).then((size) => {
        if (isCompleted) {
          result.count += 1;
          result.bytes += size;
        } else {
          result.partialCount += 1;
          result.partialBytes += size;
        }
      }),
    );
    if (pending.length >= STAT_CONCURRENCY) {
      await Promise.all(pending);
      pending = [];
    }
  }
  if (pending.length > 0) await Promise.all(pending);
  return result;
}

async function measureArtworkCache(
  rootDir: string,
  maxEntries: number,
  maxDurationMs: number,
): Promise<{ artwork: StorageUsageContract["artwork"]; truncated: boolean }> {
  const originals: StorageBucketContract = { files: 0, bytes: 0 };
  const proxies: StorageBucketContract = { files: 0, bytes: 0 };
  const other: StorageBucketContract = { files: 0, bytes: 0 };
  const stack = [rootDir];
  const deadline = performance.now() + maxDurationMs;
  let scanned = 0;
  let truncated = false;

  while (stack.length > 0) {
    if (scanned >= maxEntries || performance.now() >= deadline) {
      truncated = true;
      break;
    }
    const currentDir = stack.pop()!;
    let dir;
    try {
      dir = await fsp.opendir(currentDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }

    let pending: Array<Promise<void>> = [];
    for await (const entry of dir) {
      scanned += 1;
      if (scanned > maxEntries || performance.now() >= deadline) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const bucket = PROXY_IMAGE_FILE.test(entry.name)
        ? proxies
        : IMAGE_FILE.test(entry.name)
          ? originals
          : other;
      pending.push(
        fileSizeIfPresent(fullPath).then((size) => {
          bucket.files += 1;
          bucket.bytes += size;
        }),
      );
      if (pending.length >= STAT_CONCURRENCY) {
        await Promise.all(pending);
        pending = [];
      }
      if (scanned % YIELD_EVERY_ENTRIES === 0) {
        await yieldToEventLoop();
      }
    }
    if (pending.length > 0) await Promise.all(pending);
    if (truncated) break;
  }

  return {
    artwork: {
      originals,
      proxies,
      other,
      totalBytes: originals.bytes + proxies.bytes + other.bytes,
    },
    truncated,
  };
}

/** Measure config-owned storage asynchronously without blocking the event loop. */
export async function measureStorageUsage(options: MeasureStorageOptions = {}): Promise<StorageUsageContract> {
  const dbPath = options.dbPath ?? DB_PATH;
  const backupsDir = options.backupsDir ?? BACKUPS_DIR;
  const mediaCoverDir = options.mediaCoverDir ?? mediaCoverRoot();
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;

  const [database, backups, { artwork, truncated }] = await Promise.all([
    measureDatabase(dbPath),
    measureBackups(backupsDir),
    measureArtworkCache(mediaCoverDir, maxEntries, maxDurationMs),
  ]);

  return {
    measuredAt: new Date().toISOString(),
    truncated,
    database,
    backups,
    artwork,
  };
}

const cachedStorageUsage = new SharedRead<StorageUsageContract>(
  STORAGE_CACHE_TTL_MS,
  () => measureStorageUsage(),
);

export function getStorageUsage(options: { refresh?: boolean } = {}): Promise<StorageUsageContract> {
  if (options.refresh) cachedStorageUsage.clear();
  return cachedStorageUsage.get();
}

export function clearStorageUsageCache(): void {
  cachedStorageUsage.clear();
}
