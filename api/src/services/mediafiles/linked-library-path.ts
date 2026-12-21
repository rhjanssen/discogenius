import path from "node:path";
import { db } from "../../database.js";
import { getCurrentLibraryRootPath, resolveStoredLibraryPath } from "./library-paths.js";
import { unicodeSpellings } from "./path-utils.js";

const LINKED_TABLES = ["TrackFiles", "ExtraFiles", "MetadataFiles", "LyricFiles"];

const folded = (filePath: string) => filePath.normalize("NFC").replace(/\\/g, "/").toLowerCase();

/** The spellings SQLite's ASCII-only LOWER can yield for this path in another case or Unicode form. */
const foldedSpellings = (filePath: string) => [filePath, filePath.toLowerCase(), filePath.toUpperCase()]
  .flatMap(unicodeSpellings)
  .map((spelling) => spelling.replace(/\\/g, "/").replace(/[A-Z]/g, (letter) => letter.toLowerCase()));

/**
 * Whether a track or extra is linked to this file. Also true for a row that
 * spells the path in another case or Unicode form, or that still names an old
 * library root: such a file is in use and must not be listed or removed as a
 * stray.
 */
export function linkedLibraryPathExists(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  if (db.prepare(`
    ${LINKED_TABLES.map((table) => `SELECT 1 FROM ${table} WHERE file_path IN (SELECT value FROM json_each(@paths))`).join(" UNION ALL ")}
    LIMIT 1
  `).get({ paths: JSON.stringify(unicodeSpellings(resolved)) })) return true;

  const relativePaths = (["music", "spatial", "videos"] as const)
    .map((key) => path.relative(getCurrentLibraryRootPath(key), resolved))
    .filter((relative) => relative && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
  const rows = db.prepare(LINKED_TABLES.map((table) => `
    SELECT file_path AS filePath, relative_path AS relativePath, library_root AS libraryRoot
    FROM ${table}
    WHERE LOWER(REPLACE(relative_path, '\\', '/')) IN (SELECT value FROM json_each(@relative))
  `).join(" UNION ALL ")).all({
    relative: JSON.stringify([...new Set(relativePaths.flatMap(foldedSpellings))]),
  }) as Array<{ filePath: string; relativePath: string; libraryRoot: string }>;
  const target = folded(resolved);
  return rows.some((row) => folded(row.filePath) === target || folded(resolveStoredLibraryPath(row)) === target);
}
