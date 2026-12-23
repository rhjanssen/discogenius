import fs from "node:fs";
import path from "node:path";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";
import { getConfigSection } from "../config/config.js";
import { copyFileAtomicVerified } from "./media-file-rewrite.js";
import { getCurrentLibraryRootPath } from "./library-paths.js";

/**
 * Inside the library root, so a deletion is a rename and media servers skip
 * it. Files are grouped by the day they were deleted.
 */
export const RECYCLE_BIN_DIR_NAME = ".discogenius-recycle";
const DAY_MS = 24 * 60 * 60 * 1000;

function libraryRoots(): string[] {
  return (["music", "spatial", "videos"] as const).map(getCurrentLibraryRootPath).filter(Boolean).map((root) => path.resolve(root));
}

function unusedPath(filePath: string): string {
  const { dir, name, ext } = path.parse(filePath);
  let candidate = filePath;
  for (let index = 2; fs.existsSync(candidate); index++) candidate = path.join(dir, `${name}_${index}${ext}`);
  return candidate;
}

/** Moves the file to the recycle bin. False when the bin is off or the file is in no library: the caller deletes. */
export function recycleLibraryFile(filePath: string): boolean {
  if (getConfigSection("monitoring").recycle_bin_days === 0) return false;
  // Real paths: a stored path can name the library through a link or in another case.
  const source = path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
  const root = libraryRoots()
    .filter((candidate) => fs.existsSync(candidate))
    .map((candidate) => fs.realpathSync.native(candidate))
    .filter((candidate) => source.startsWith(candidate + path.sep))
    .sort((left, right) => right.length - left.length)[0];
  if (!root) return false;
  const day = new Date().toISOString().slice(0, 10);
  const destination = unusedPath(path.join(root, RECYCLE_BIN_DIR_NAME, day, path.relative(root, source)));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.renameSync(filePath, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copyFileAtomicVerified(filePath, destination);
    fs.rmSync(filePath);
  }
  return true;
}

export function removeLibraryFile(filePath: string): void {
  if (!fs.lstatSync(filePath, { throwIfNoEntry: false })) return;
  if (!recycleLibraryFile(filePath)) fs.rmSync(filePath, { force: true });
  libraryFoldersChanged(path.dirname(filePath));
}

/** Removes the days that are past the retention, or all of them when the bin is off. */
export async function emptyExpiredRecycleBins(nowMs = Date.now()): Promise<number> {
  const retention = getConfigSection("monitoring").recycle_bin_days;
  let removed = 0;
  for (const root of libraryRoots()) {
    const bin = path.join(root, RECYCLE_BIN_DIR_NAME);
    if (!fs.existsSync(bin)) continue;
    try {
      for (const day of await fs.promises.readdir(bin)) {
        const deletedAt = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
        if (Number.isNaN(deletedAt) || (retention > 0 && nowMs < deletedAt + (retention + 1) * DAY_MS)) continue;
        await fs.promises.rm(path.join(bin, day), { recursive: true, force: true });
        removed += 1;
      }
    } catch (error) {
      console.warn(`[RecycleBin] Could not empty ${bin}; housekeeping tries again next time:`, error);
    }
  }
  return removed;
}
