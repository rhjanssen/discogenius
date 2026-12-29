import fs from "node:fs";
import path from "node:path";
import { isInside, normalizeFolder } from "../media-servers/folder-mapping.js";
import { libraryFoldersChanged } from "../media-servers/library-changes.js";
import { getConfigSection } from "../config/config.js";
import { copyFileAtomicVerified } from "./media-file-rewrite.js";
import { getCurrentLibraryRootPath } from "./library-paths.js";

/**
 * Inside the library root, so a deletion is a rename. `.ignore` (Jellyfin) and
 * `.plexignore` (Plex) are written inside the root so media servers skip it.
 * Files are grouped by the day they were deleted.
 */
export const RECYCLE_BIN_DIR_NAME = ".discogenius-recycle";
const RECYCLE_BIN_IGNORE_FILES: ReadonlyArray<readonly [string, string]> = [
  [".ignore", ""],
  [".plexignore", "*\n"],
];
const DAY_MS = 24 * 60 * 60 * 1000;

type LibraryRootEntry = { key: "music" | "spatial" | "videos"; root: string };

function libraryRoots(): LibraryRootEntry[] {
  return (["music", "spatial", "videos"] as const)
    .map((key) => ({ key, root: getCurrentLibraryRootPath(key) }))
    .filter((entry) => Boolean(entry.root))
    .map((entry) => ({ key: entry.key, root: path.resolve(entry.root) }));
}

function configuredRecycleBinPath(): string | null {
  const configured = getConfigSection("monitoring").recycle_bin_path?.trim() || "";
  return configured ? path.resolve(configured) : null;
}

function ensureRecycleBinIgnoreFiles(binRoot: string): void {
  fs.mkdirSync(binRoot, { recursive: true });
  for (const [name, content] of RECYCLE_BIN_IGNORE_FILES) {
    try {
      fs.writeFileSync(path.join(binRoot, name), content, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export function isRecycleBinPath(filePath: string): boolean {
  const normalized = normalizeFolder(filePath);
  const isWindows = /^([a-z]:|\/\/)/i.test(normalized);
  const target = isWindows ? RECYCLE_BIN_DIR_NAME.toLowerCase() : RECYCLE_BIN_DIR_NAME;
  if (normalized.split("/").some((segment) => (isWindows ? segment.toLowerCase() : segment) === target)) {
    return true;
  }
  const customBin = configuredRecycleBinPath();
  return Boolean(customBin && isInside(filePath, customBin));
}

function unusedPath(filePath: string): string {
  const { dir, name, ext } = path.parse(filePath);
  let candidate = filePath;
  for (let index = 2; fs.existsSync(candidate); index++) candidate = path.join(dir, `${name}_${index}${ext}`);
  return candidate;
}

/** Moves the file to the recycle bin. False when the bin is off or the file is in no library: the caller deletes. */
export function recycleLibraryFile(filePath: string, originalPath = filePath): boolean {
  const monitoring = getConfigSection("monitoring");
  if (monitoring.recycle_bin_days === 0) return false;
  // Real paths: a stored path can name the library through a link or in another case.
  const source = path.join(fs.realpathSync.native(path.dirname(originalPath)), path.basename(originalPath));
  const matched = libraryRoots()
    .filter((entry) => fs.existsSync(entry.root))
    .map((entry) => ({ key: entry.key, root: fs.realpathSync.native(entry.root) }))
    .filter((entry) => source.startsWith(entry.root + path.sep))
    .sort((left, right) => right.root.length - left.root.length)[0];
  if (!matched) return false;
  const day = new Date().toISOString().slice(0, 10);
  const relative = path.relative(matched.root, source);
  const customBin = configuredRecycleBinPath();
  const binRoot = customBin ?? path.join(matched.root, RECYCLE_BIN_DIR_NAME);
  const destination = unusedPath(
    customBin
      ? path.join(binRoot, day, matched.key, relative)
      : path.join(binRoot, day, relative),
  );
  ensureRecycleBinIgnoreFiles(binRoot);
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
export async function emptyExpiredRecycleBins(
  nowMs = Date.now(),
  options?: { isCancelled?: () => boolean; isTimedOut?: () => boolean; yieldToEventLoop?: () => Promise<void> },
): Promise<number> {
  const retention = getConfigSection("monitoring").recycle_bin_days;
  const bins = new Set(libraryRoots().map((entry) => path.join(entry.root, RECYCLE_BIN_DIR_NAME)));
  const customBin = configuredRecycleBinPath();
  if (customBin) bins.add(customBin);
  let removed = 0;
  for (const bin of bins) {
    if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
    if (options?.isTimedOut?.()) return removed;
    if (options?.yieldToEventLoop) await options.yieldToEventLoop();
    if (!fs.existsSync(bin)) continue;
    try {
      for (const day of await fs.promises.readdir(bin)) {
        if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
        if (options?.isTimedOut?.()) return removed;
        if (options?.yieldToEventLoop) await options.yieldToEventLoop();
        const deletedAt = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
        if (Number.isNaN(deletedAt) || (retention > 0 && nowMs < deletedAt + (retention + 1) * DAY_MS)) continue;
        await fs.promises.rm(path.join(bin, day), { recursive: true, force: true });
        removed += 1;
      }
    } catch (error) {
      if (options?.isCancelled?.()) throw new Error("Housekeeping cancellation requested");
      console.warn(`[RecycleBin] Could not empty ${bin}; housekeeping tries again next time:`, error);
    }
  }
  return removed;
}
