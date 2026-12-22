import fs from "fs";
import path from "path";
import { db } from "../../database.js";
import { Config } from "../config/config.js";
import { normalizeComparablePath } from "./path-utils.js";
import type { library_root } from "../config/naming.js";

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

  for (const key of ["music", "spatial", "videos"] as const) {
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

    for (const key of ["music", "spatial", "videos"] as const) {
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
  try { fs.lstatSync(file); return false; }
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

function translateExpectedPath(
  expectedPath: string | null | undefined,
  libraryRootKey: library_root | null,
): string | null {
  if (!expectedPath || !libraryRootKey) return expectedPath || null;

  const currentRoot = getCurrentLibraryRootPath(libraryRootKey);
  if (isWithinRoot(expectedPath, currentRoot)) {
    return expectedPath;
  }

  return expectedPath;
}

export function reconcileStoredLibraryPaths(): {
  libraryFilesUpdated: number;
  libraryFilesDeduplicated: number;
  unmappedFilesUpdated: number;
} {
  const libraryRows = db.prepare(`
    SELECT id, file_path, relative_path, library_root, expected_path
    FROM TrackFiles
  `).all() as Array<{
    id: number;
    file_path: string;
    relative_path: string | null;
    library_root: string;
    expected_path: string | null;
  }>;

  const unmappedRows = db.prepare(`
    SELECT id, file_path, relative_path, library_root
    FROM UnmappedFiles
  `).all() as Array<{
    id: number;
    file_path: string;
    relative_path: string | null;
    library_root: string;
  }>;

  const updateLibraryFile = db.prepare(`
    UPDATE TrackFiles
    SET file_path = ?,
        relative_path = ?,
        library_root = ?,
        filename = ?,
        extension = ?,
        expected_path = ?,
        verified_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const deleteLibraryFile = db.prepare(`DELETE FROM TrackFiles WHERE id = ?`);
  const findLibraryConflict = db.prepare(`SELECT id FROM TrackFiles WHERE file_path = ? AND id != ? LIMIT 1`);

  const updateUnmappedFile = db.prepare(`
    UPDATE UnmappedFiles
    SET file_path = ?,
        relative_path = ?,
        library_root = ?,
        filename = ?,
        extension = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const deleteUnmappedFile = db.prepare(`DELETE FROM UnmappedFiles WHERE id = ?`);
  const findUnmappedConflict = db.prepare(`SELECT id FROM UnmappedFiles WHERE file_path = ? AND id != ? LIMIT 1`);

  let libraryFilesUpdated = 0;
  let libraryFilesDeduplicated = 0;
  let unmappedFilesUpdated = 0;

  db.transaction(() => {
    for (const row of libraryRows) {
      const libraryRootKey = resolveLibraryRootKey(row.library_root, row.file_path);
      if (!libraryRootKey) continue;

      const currentRoot = getCurrentLibraryRootPath(libraryRootKey);
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      });

      if (!fs.existsSync(resolvedFilePath)) continue;

      const nextRelativePath = path.relative(currentRoot, resolvedFilePath);
      const nextExpectedPath = translateExpectedPath(row.expected_path, libraryRootKey);
      const normalizedCurrentPath = normalizeComparablePath(row.file_path);
      const normalizedResolvedPath = normalizeComparablePath(resolvedFilePath);
      const normalizedStoredRoot = normalizeComparablePath(row.library_root);
      const normalizedCurrentRoot = normalizeComparablePath(currentRoot);

      if (
        normalizedCurrentPath === normalizedResolvedPath &&
        normalizedStoredRoot === normalizedCurrentRoot &&
        (row.relative_path || "") === nextRelativePath &&
        (row.expected_path || null) === nextExpectedPath
      ) {
        continue;
      }

      const conflict = findLibraryConflict.get(resolvedFilePath, row.id) as { id: number } | undefined;
      if (conflict) {
        deleteLibraryFile.run(row.id);
        libraryFilesDeduplicated++;
        continue;
      }

      updateLibraryFile.run(
        resolvedFilePath,
        nextRelativePath,
        currentRoot,
        path.basename(resolvedFilePath),
        path.extname(resolvedFilePath).replace(".", ""),
        nextExpectedPath,
        row.id,
      );
      libraryFilesUpdated++;
    }

    // Reconcile sidecar tables
    const sidecarTables = ["MetadataFiles", "LyricFiles", "ExtraFiles"] as const;
    for (const table of sidecarTables) {
      const rows = db.prepare(`
        SELECT id AS id, file_path AS file_path, relative_path AS relative_path, library_root AS library_root, expected_path AS expected_path
        FROM ${table}
      `).all() as Array<{
        id: number;
        file_path: string;
        relative_path: string | null;
        library_root: string;
        expected_path: string | null;
      }>;

      const updateStmt = db.prepare(`
        UPDATE ${table}
        SET file_path = ?,
            relative_path = ?,
            library_root = ?,
            extension = ?,
            expected_path = ?,
            last_updated = CURRENT_TIMESTAMP
        WHERE id = ?
      `);
      const deleteStmt = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
      const findConflict = db.prepare(`SELECT id FROM ${table} WHERE file_path = ? AND Id != ? LIMIT 1`);

      for (const row of rows) {
        const libraryRootKey = resolveLibraryRootKey(row.library_root, row.file_path);
        if (!libraryRootKey) continue;

        const currentRoot = getCurrentLibraryRootPath(libraryRootKey);
        const resolvedFilePath = resolveStoredLibraryPath({
          filePath: row.file_path,
          libraryRoot: row.library_root,
          relativePath: row.relative_path,
        });

        if (!fs.existsSync(resolvedFilePath)) continue;

        const nextRelativePath = path.relative(currentRoot, resolvedFilePath);
        const nextExpectedPath = translateExpectedPath(row.expected_path, libraryRootKey);
        const normalizedCurrentPath = normalizeComparablePath(row.file_path);
        const normalizedResolvedPath = normalizeComparablePath(resolvedFilePath);
        const normalizedStoredRoot = normalizeComparablePath(row.library_root);
        const normalizedCurrentRoot = normalizeComparablePath(currentRoot);

        if (
          normalizedCurrentPath === normalizedResolvedPath &&
          normalizedStoredRoot === normalizedCurrentRoot &&
          (row.relative_path || "") === nextRelativePath &&
          (row.expected_path || null) === nextExpectedPath
        ) {
          continue;
        }

        const conflict = findConflict.get(resolvedFilePath, row.id) as { id: number } | undefined;
        if (conflict) {
          deleteStmt.run(row.id);
          libraryFilesDeduplicated++;
          continue;
        }

        updateStmt.run(
          resolvedFilePath,
          nextRelativePath,
          currentRoot,
          path.extname(resolvedFilePath).replace(".", ""),
          nextExpectedPath,
          row.id,
        );
        libraryFilesUpdated++;
      }
    }

    for (const row of unmappedRows) {
      const libraryRootKey = resolveLibraryRootKey(row.library_root, row.file_path);
      if (!libraryRootKey) continue;

      const currentRoot = getCurrentLibraryRootPath(libraryRootKey);
      const resolvedFilePath = resolveStoredLibraryPath({
        filePath: row.file_path,
        libraryRoot: row.library_root,
        relativePath: row.relative_path,
      });

      if (!fs.existsSync(resolvedFilePath)) continue;

      const nextRelativePath = path.relative(currentRoot, resolvedFilePath);
      const normalizedCurrentPath = normalizeComparablePath(row.file_path);
      const normalizedResolvedPath = normalizeComparablePath(resolvedFilePath);
      const normalizedStoredRoot = normalizeComparablePath(row.library_root);
      const normalizedCurrentRoot = normalizeComparablePath(currentRoot);

      if (
        normalizedCurrentPath === normalizedResolvedPath &&
        normalizedStoredRoot === normalizedCurrentRoot &&
        (row.relative_path || "") === nextRelativePath
      ) {
        continue;
      }

      const conflict = findUnmappedConflict.get(resolvedFilePath, row.id) as { id: number } | undefined;
      if (conflict) {
        deleteUnmappedFile.run(row.id);
        continue;
      }

      updateUnmappedFile.run(
        resolvedFilePath,
        nextRelativePath,
        currentRoot,
        path.basename(resolvedFilePath),
        path.extname(resolvedFilePath).replace(".", ""),
        row.id,
      );
      unmappedFilesUpdated++;
    }
  })();

  if (libraryFilesUpdated > 0 || libraryFilesDeduplicated > 0 || unmappedFilesUpdated > 0) {
    console.log(
      `[LibraryPaths] Reconciled stored paths: ` +
      `${libraryFilesUpdated} library file(s) updated, ` +
      `${libraryFilesDeduplicated} duplicate stale record(s) removed, ` +
      `${unmappedFilesUpdated} unmapped file(s) updated`,
    );
  }

  return {
    libraryFilesUpdated,
    libraryFilesDeduplicated,
    unmappedFilesUpdated,
  };
}
