import type Database from "better-sqlite3";

/** When a service was last searched for an album it does not have. Additive; user_version stays 46. */
export function createProviderSearchSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ProviderSearchMisses (
      provider TEXT NOT NULL,
      release_group_id INTEGER NOT NULL REFERENCES Albums(id) ON DELETE CASCADE,
      searched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(release_group_id, provider)
    ) WITHOUT ROWID;
  `);
}
