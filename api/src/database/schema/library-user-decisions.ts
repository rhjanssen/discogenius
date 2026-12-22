import type Database from "better-sqlite3";

const REPAIRED_KEY = "schema.migration.library-user-decisions";

/**
 * User-decision provenance and curation reasons.
 *
 * Additive. user_version stays 46. `locked = 1` and `decision = 'user'` are
 * the same album decision. A manual edition is `decision = 'user'` on that
 * edition. Unmonitor deletes the monitored row and writes LibraryUserExclusions
 * so the next curation pass cannot put it back.
 */
export function migrateLibraryUserDecisions(db: Database.Database): void {
  const tableExists = (name: string): boolean => Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
  const columnNames = (table: string): Set<string> => new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name),
  );

  if (tableExists("LibraryAlbums")) {
    const columns = columnNames("LibraryAlbums");
    if (!columns.has("decision")) {
      db.exec("ALTER TABLE LibraryAlbums ADD COLUMN decision TEXT NOT NULL DEFAULT 'curation'");
    }
  }
  if (tableExists("LibraryEditions")) {
    const columns = columnNames("LibraryEditions");
    if (!columns.has("decision")) {
      db.exec("ALTER TABLE LibraryEditions ADD COLUMN decision TEXT NOT NULL DEFAULT 'curation'");
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS LibraryUserExclusions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_id INTEGER NOT NULL,
      release_group_id INTEGER NOT NULL,
      edition_id INTEGER,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE,
      FOREIGN KEY(release_group_id) REFERENCES Albums(id) ON DELETE CASCADE,
      FOREIGN KEY(edition_id) REFERENCES AlbumEditions(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_library_user_exclusions_album
      ON LibraryUserExclusions(library_id, release_group_id) WHERE edition_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_library_user_exclusions_edition
      ON LibraryUserExclusions(library_id, edition_id) WHERE edition_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_user_exclusions_group
      ON LibraryUserExclusions(release_group_id);

    CREATE TABLE IF NOT EXISTS LibraryCurationOutcomes (
      library_id INTEGER NOT NULL,
      release_group_id INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('replaced', 'waiting')),
      replacement_title TEXT,
      covered INTEGER,
      total INTEGER,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(library_id, release_group_id),
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE,
      FOREIGN KEY(release_group_id) REFERENCES Albums(id) ON DELETE CASCADE
    );
  `);

  if (!tableExists("LibraryAlbums")) return;
  if (db.prepare("SELECT 1 FROM config WHERE key = ?").get(REPAIRED_KEY)) return;
  db.transaction(() => {
    repairRecordedDecisions(db);
    db.prepare("INSERT INTO config (key, value, description) VALUES (?, 'applied', ?)")
      .run(REPAIRED_KEY, "Album locks and manual edition choices from older releases are recorded as user decisions");
  })();
}

function repairRecordedDecisions(db: Database.Database): void {
  // An import is not an edition choice. Rows that only an import marked
  // 'manual' go back to automatic before the lock pass below.
  db.exec(`
    UPDATE LibraryAlbums SET selection_mode = 'auto'
    WHERE selection_mode = 'manual' AND locked = 0 AND reason = 'canonical_manual_import';
  `);
  db.exec(`
    UPDATE LibraryEditions SET selection_mode = 'auto'
    WHERE selection_mode = 'manual' AND reason = 'canonical_manual_import';
  `);
  // A manual choice is a user decision. Locked rows already are.
  db.exec(`
    UPDATE LibraryAlbums
    SET locked = 1
    WHERE locked = 0
      AND (
        selection_mode = 'manual'
        -- Uncorrelated row-value IN: SQLite materialises the manual editions
        -- once. The correlated EXISTS rescanned every edition of the library
        -- per album row (22.9 s at boot on the 168k fixture; now ~8 ms).
        OR (library_id, release_group_id) IN (
          SELECT monitored.library_id, edition.release_group_id
          FROM LibraryEditions monitored
          JOIN AlbumEditions edition ON edition.id = monitored.edition_id
          WHERE monitored.selection_mode = 'manual'
        )
      );
    UPDATE LibraryAlbums
    SET decision = 'user'
    WHERE locked = 1 AND decision != 'user';
    UPDATE LibraryEditions
    SET decision = 'user'
    WHERE selection_mode = 'manual' AND decision != 'user';
  `);
}
