import type Database from "better-sqlite3";

/**
 * Walk a whole table in primary-key windows: one short read per window, so no
 * single statement holds a snapshot, or a cold hard disk, for minutes.
 *
 * `sql` takes the window as `id > ? AND id <= ?`. Yield to the event loop
 * between windows.
 */
export function* readIdWindows<Row>(
  db: Database.Database,
  table: string,
  size: number,
  sql: string,
): Generator<Row[]> {
  const last = (db.prepare(`SELECT MAX(id) FROM ${table}`).pluck().get() as number | null) ?? 0;
  const read = db.prepare(sql);
  for (let after = 0; after < last; after += size) {
    yield read.all(after, after + size) as Row[];
  }
}
