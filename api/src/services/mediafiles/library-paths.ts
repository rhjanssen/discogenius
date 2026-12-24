import fs from "fs";
import path from "path";
import { Config } from "../config/config.js";
import { normalizeComparablePath } from "./path-utils.js";
import type { library_root } from "../config/naming.js";
import { isSpatialAudioQuality } from "../../utils/spatial-audio.js";

export type CurrentLibraryRoots = Readonly<Record<library_root, string>>;

function isAbsolutePathLike(inputPath: string): boolean {
  return path.isAbsolute(inputPath) || /^[A-Za-z]:[\\/]/.test(String(inputPath || ""));
}

function basenameForCompare(inputPath: string): string {
  const normalized = normalizeComparablePath(inputPath);
  const segments = normalized.split("/").filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : "";
}

function currentRootPath(
  key: library_root,
  roots?: CurrentLibraryRoots,
): string {
  return roots?.[key] ?? getCurrentLibraryRootPath(key);
}

function guessRootKeyFromStoredPath(
  candidatePath: string,
  roots?: CurrentLibraryRoots,
): library_root | null {
  const candidateBase = basenameForCompare(candidatePath);
  if (!candidateBase) {
    return null;
  }

  for (const key of LIBRARY_ROOT_KEYS) {
    const currentBase = basenameForCompare(currentRootPath(key, roots));
    if (candidateBase === currentBase) {
      return key;
    }
  }

  return null;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const normalizedCandidate = normalizeComparablePath(candidatePath);
  const normalizedRoot = normalizeComparablePath(rootPath);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

function relativeFromRoot(candidatePath: string, rootPath: string): string | null {
  if (!candidatePath || !rootPath || !isWithinRoot(candidatePath, rootPath)) {
    return null;
  }

  const normalizedCandidate = normalizeComparablePath(candidatePath);
  const normalizedRoot = normalizeComparablePath(rootPath);
  if (normalizedCandidate === normalizedRoot) {
    return "";
  }

  return normalizedCandidate.slice(normalizedRoot.length + 1).split("/").join(path.sep);
}

function normalizeRelativePath(relativePath: string | null | undefined): string | null {
  if (!relativePath) return null;

  const segments = String(relativePath)
    .split(/[\\/]+/g)
    .filter(Boolean)
    .filter((segment) => segment !== "." && segment !== "..");

  return segments.length > 0 ? path.join(...segments) : "";
}

const RESERVED_DIRECTORIES = new Set([".zfs", ".git", ".vs", ".appledouble", "$recycle.bin", "system volume information", "@eadir"]);

/** Folders inside a library root that hold no library files, such as downloads in progress (`.discogenius-staging`). */
export function isReservedLibraryDirectory(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_DIRECTORIES.has(lower) || lower.startsWith(".discogenius-");
}

export function getCurrentLibraryRootPath(libraryRoot: library_root): string {
  if (libraryRoot === "music") return Config.getMusicPath();
  if (libraryRoot === "spatial") return Config.getSpatialPath();
  return Config.getVideoPath();
}

const LIBRARY_ROOT_KEYS = ["music", "spatial", "videos"] as const;
const VIDEO_LIBRARY_EXTENSIONS = new Set([".mp4", ".ts", ".mkv", ".webm", ".m4v", ".mov", ".jpg", ".png"]);

/** The library folders, each once: libraries may share a folder. */
export function distinctLibraryRoots(): Array<{ key: library_root; path: string }> {
  const seen = new Set<string>();
  return LIBRARY_ROOT_KEYS
    .map((key) => ({ key, path: path.resolve(getCurrentLibraryRootPath(key)) }))
    .filter((root) => !seen.has(root.path) && Boolean(seen.add(root.path)));
}

/** The library a file on disk belongs to. In a shared folder the file itself decides. */
export function libraryRootKeyForFile(rootPath: string, filePath: string, quality?: string | null): library_root {
  const keys = LIBRARY_ROOT_KEYS.filter((key) => path.resolve(getCurrentLibraryRootPath(key)) === path.resolve(rootPath));
  if (keys.length > 1) {
    const parsed = path.parse(filePath);
    if (keys.includes("videos") && VIDEO_LIBRARY_EXTENSIONS.has(parsed.ext.toLowerCase())) return "videos";
    if (keys.includes("spatial")
      && isSpatialAudioQuality(quality ?? parsed.name.match(/\[([^\]]+)\]$/)?.[1])) return "spatial";
  }
  return keys[0] ?? "music";
}

export function resolveLibraryRootKey(
  libraryRoot: string | null | undefined,
  filePath?: string | null | undefined,
  roots?: CurrentLibraryRoots,
): library_root | null {
  const direct = String(libraryRoot || "").trim();
  if (direct === "music" || direct === "spatial" || direct === "videos") {
    return direct;
  }

  const candidates = [libraryRoot, filePath]
    .map((value) => String(value || "").trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    const guessedKey = guessRootKeyFromStoredPath(candidate, roots);
    if (guessedKey) {
      return guessedKey;
    }

    for (const key of LIBRARY_ROOT_KEYS) {
      if (isWithinRoot(candidate, currentRootPath(key, roots))) {
        return key;
      }
    }
  }

  return null;
}

export function resolveLibraryRootPath(
  libraryRoot: string | null | undefined,
  filePath?: string | null | undefined,
): string | null {
  const key = resolveLibraryRootKey(libraryRoot, filePath);
  if (key) {
    return getCurrentLibraryRootPath(key);
  }

  const trimmed = String(libraryRoot || "").trim();
  return trimmed && isAbsolutePathLike(trimmed) ? trimmed : null;
}

/** A missing file is an orphan only while its library root is available.
 * Permission/I/O failures and disconnected roots must never erase inventory. */
export function isMissingLibraryFile(options: {
  filePath: string; libraryRoot: string; relativePath?: string | null;
}): boolean {
  const file = resolveStoredLibraryPath(options);
  // An empty file holds no music: it counts as missing, so the track is wanted again.
  try { return fs.lstatSync(file).size === 0; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const root = resolveLibraryRootPath(options.libraryRoot, file);
  try {
    if (root && fs.lstatSync(root).isDirectory()) {
      // Like Lidarr's empty-root guard, an empty mount point cannot establish
      // that previously owned files disappeared. Read one entry, not the entire
      // root listing, and only perform this check for a missing owned/review file.
      const directory = fs.opendirSync(root);
      try {
        if (directory.readSync() !== null) return true;
      } finally { directory.closeSync(); }
    }
  } catch { /* Report the root, rather than treating every child as deleted. */ }
  throw new Error(`Library root unavailable or empty; inventory was preserved: ${root || options.libraryRoot}`);
}

/**
 * Where a library row says the file is. Rename preview compares this absolute
 * path with the computed expected path and does not stat the disk.
 * `relative_path` is root-relative, so it never equals an absolute expected path.
 */
export function currentRenamePath(filePath: string): string {
  return path.resolve(filePath);
}

export function renamePathsMatch(current: string, expected: string | null | undefined): boolean {
  if (!expected) return false;
  return path.resolve(current).normalize("NFC") === path.resolve(expected).normalize("NFC");
}

export function resolveStoredLibraryPath(options: {
  filePath: string;
  libraryRoot?: string | null;
  relativePath?: string | null;
}): string {
  const { filePath, libraryRoot, relativePath } = options;
  if (!filePath) return filePath;
  if (fs.existsSync(filePath)) return filePath;

  const key = resolveLibraryRootKey(libraryRoot, filePath);
  if (!key) return filePath;

  const currentRoot = getCurrentLibraryRootPath(key);
  const relativeCandidates = new Set<string>();
  const normalizedRelativePath = normalizeRelativePath(relativePath);
  if (normalizedRelativePath !== null) {
    relativeCandidates.add(normalizedRelativePath);
  }

  const rootCandidates = [
    String(libraryRoot || "").trim(),
    currentRoot,
  ].filter(Boolean);

  for (const candidateRoot of rootCandidates) {
    const derivedRelative = relativeFromRoot(filePath, candidateRoot);
    if (derivedRelative !== null) {
      relativeCandidates.add(derivedRelative);
    }
  }

  for (const candidateRelative of relativeCandidates) {
    const targetPath = candidateRelative
      ? path.join(currentRoot, candidateRelative)
      : currentRoot;

    if (fs.existsSync(targetPath)) {
      return targetPath;
    }
  }

  const fallbackRelative = normalizedRelativePath ?? [...relativeCandidates][0] ?? null;
  if (fallbackRelative !== null) {
    return fallbackRelative ? path.join(currentRoot, fallbackRelative) : currentRoot;
  }

  return filePath;
}
