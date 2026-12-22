import { db } from "../../database.js";

type TextLibraryFileRow = {
  id: number;
  file_type: string;
  file_path: string;
  relative_path: string | null;
  library_root: string | null;
};

export function findTextLibraryFileByPath(filePath: string): TextLibraryFileRow | null {
  return (db.prepare(`
    SELECT id, file_type, file_path, relative_path, library_root
    FROM (
      SELECT
        0 AS source_order,
        id AS id,
        'lyrics' AS file_type,
        file_path AS file_path,
        relative_path AS relative_path,
        library_root AS library_root
      FROM LyricFiles
      WHERE file_path = ?

      UNION ALL

      SELECT
        1 AS source_order,
        id AS id,
        file_type AS file_type,
        file_path AS file_path,
        relative_path AS relative_path,
        library_root AS library_root
      FROM MetadataFiles
      WHERE file_path = ?
        AND file_type IN ('nfo', 'bio', 'review')

      UNION ALL

      SELECT
        2 AS source_order,
        id,
        file_type,
        file_path,
        relative_path,
        library_root
      FROM TrackFiles
      WHERE file_path = ?
        AND file_type IN ('lyrics', 'bio', 'review', 'nfo')
    )
    ORDER BY source_order ASC, id DESC
    LIMIT 1
  `).get(filePath, filePath, filePath) as TextLibraryFileRow | undefined) ?? null;
}

export function findLibraryFileById(syntheticId: number): {
  id: number;
  file_path: string;
  library_root: string;
  relative_path: string | null;
  file_type: string;
  quality?: string | null;
  codec?: string | null;
} | null {
  if (syntheticId >= 30000000) {
    const id = syntheticId - 30000000;
    const row = db.prepare("SELECT file_path, library_root, relative_path, quality FROM LyricFiles WHERE id = ?").get(id) as any;
    if (!row) return null;
    return {
      id,
      file_path: row.file_path,
      library_root: row.library_root,
      relative_path: row.relative_path,
      file_type: "lyrics",
      quality: row.quality,
    };
  }
  if (syntheticId >= 20000000) {
    const id = syntheticId - 20000000;
    const row = db.prepare("SELECT file_path, library_root, relative_path, file_type FROM ExtraFiles WHERE id = ?").get(id) as any;
    if (!row) return null;
    return {
      id,
      file_path: row.file_path,
      library_root: row.library_root,
      relative_path: row.relative_path,
      file_type: row.file_type,
    };
  }
  if (syntheticId >= 10000000) {
    const id = syntheticId - 10000000;
    const row = db.prepare("SELECT file_path, library_root, relative_path, file_type FROM MetadataFiles WHERE id = ?").get(id) as any;
    if (!row) return null;
    return {
      id,
      file_path: row.file_path,
      library_root: row.library_root,
      relative_path: row.relative_path,
      file_type: row.file_type,
    };
  }

  const row = db.prepare("SELECT id, file_path, library_root, relative_path, file_type, quality, codec FROM TrackFiles WHERE id = ?").get(syntheticId) as any;
  if (!row) return null;
  return {
    id: row.id,
    file_path: row.file_path,
    library_root: row.library_root,
    relative_path: row.relative_path,
    file_type: row.file_type,
    quality: row.quality,
    codec: row.codec,
  };
}
