import fs from "node:fs";
import Database from "better-sqlite3";

import { ensurePlannerStatistics } from "./schema/planner-statistics.js";
import { ensureSearchIndexes } from "./schema/search.js";

/**
 * Rewrites the database without the rows of some tables.
 *
 * Deleting a row looks up every index on it, and MusicBrainz ids scatter those
 * over the whole index: about ten disk reads per track, days for a large catalog
 * on a hard disk. So, like VACUUM, this writes a new file with the rows that
 * stay, in order, and copies that over the database in one transaction. Until
 * then the database is not touched: a crash or a full disk changes nothing.
 */
export interface RowsToLeaveOut {
  table: string;
  /** SQL condition. Unqualified table names are the new file, `source.` is the database. */
  where: string;
  /** Tables `where` reads in the new file. They keep every reference to this table. */
  after: string[];
}

interface ForeignKey {
  child: string;
  parent: string;
  action: string;
  columns: Array<{ from: string; to: string }>;
}

const quote = (name: string) => `"${name.replace(/"/g, "\"\"")}"`;

function readForeignKeys(db: Database.Database, child: string): ForeignKey[] {
  const keys = new Map<number, ForeignKey>();
  for (const row of db.pragma(`source.foreign_key_list(${quote(child)})`) as Array<{
    id: number; table: string; from: string; to: string | null; on_delete: string;
  }>) {
    const key = keys.get(row.id) ?? { child, parent: row.table, action: row.on_delete, columns: [] };
    key.columns.push({ from: row.from, to: row.to ?? "id" });
    keys.set(row.id, key);
  }
  return [...keys.values()];
}

/** True for a row whose parent is not in the new file. */
const orphaned = (key: ForeignKey, child: string) => `(
  ${key.columns.map(({ from }) => `${child}.${quote(from)} IS NOT NULL`).join(" AND ")}
  AND NOT EXISTS (
    SELECT 1 FROM main.${quote(key.parent)} AS parent
    WHERE ${key.columns.map(({ from, to }) => `parent.${quote(to)} = ${child}.${quote(from)}`).join(" AND ")}
  )
)`;

/** Returns the foreign keys of rows that were copied before their parent was. */
function copyRows(
  target: Database.Database,
  leaveOut: RowsToLeaveOut[],
  createIndexes: (table: string) => void,
): ForeignKey[] {
  const tables = target.prepare("SELECT name FROM pragma_table_list WHERE schema = 'source' AND type = 'table' AND name NOT LIKE 'sqlite_%'")
    .pluck().all() as string[];
  const undecided = new Set(leaveOut.map((rule) => rule.table));
  const started = new Set<string>();
  /** Tables that may have lost rows. */
  const shrunk = new Set<string>();
  const unchecked: ForeignKey[] = [];

  const copy = (table: string, where?: string) => {
    if (started.has(table)) return;
    started.add(table);
    const keys = readForeignKeys(target, table).filter((key) => key.parent !== table);
    for (const key of keys) {
      if (undecided.has(key.parent)) unchecked.push(key);
      else copy(key.parent);
    }
    const name = quote(table);
    const affected = keys.filter((key) => shrunk.has(key.parent));
    const drop = [
      ...(where ? [`(${where})`] : []),
      ...affected.filter((key) => key.action === "CASCADE").map((key) => orphaned(key, name)),
    ];
    const cleared = new Map(affected.filter((key) => key.action === "SET NULL")
      .flatMap((key) => key.columns.map(({ from }) => [from, orphaned(key, name)] as const)));
    const columns = (target.pragma(`source.table_xinfo(${name})`) as Array<{ name: string; hidden: number }>)
      .filter((column) => column.hidden === 0).map((column) => column.name);
    const values = columns.map((column) => {
      const lost = cleared.get(column);
      return lost ? `CASE WHEN NOT ${lost} THEN ${name}.${quote(column)} END` : `${name}.${quote(column)}`;
    });
    target.exec(`
      INSERT INTO main.${name} (${columns.map(quote).join(", ")})
      SELECT ${values.join(", ")} FROM source.${name} AS ${name}
      ${drop.length ? `WHERE NOT (${drop.join(" OR ")})` : ""}
    `);
    if (drop.length) shrunk.add(table);
    for (const key of affected.filter((candidate) => !["CASCADE", "SET NULL"].includes(candidate.action))) {
      if (target.prepare(`SELECT 1 FROM main.${name} AS ${name} WHERE ${orphaned(key, name)} LIMIT 1`).get()) {
        throw new Error(`${table}.${key.columns[0].from} still needs a ${key.parent} row that would be left out`);
      }
    }
  };

  for (const rule of leaveOut) {
    for (const table of rule.after) {
      copy(table);
      createIndexes(table);
    }
    undecided.delete(rule.table);
    copy(rule.table, rule.where);
  }
  for (const table of tables) copy(table);

  return unchecked.filter((key) => shrunk.has(key.parent));
}

/** What deleting the parent would have done to these rows. */
function followDelete(target: Database.Database, key: ForeignKey): void {
  const child = quote(key.child);
  if (key.action === "CASCADE") target.exec(`DELETE FROM main.${child} WHERE ${orphaned(key, child)}`);
  else target.exec(`UPDATE main.${child} SET ${key.columns.map(({ from }) => `${quote(from)} = NULL`).join(", ")} WHERE ${orphaned(key, child)}`);
}

/**
 * The caller holds the write lock until this returns. `prepare` registers what
 * the conditions use; `finish` changes the new file before it replaces the old.
 */
export async function rewriteWithout(
  databasePath: string,
  leaveOut: RowsToLeaveOut[],
  { prepare, finish }: Record<"prepare" | "finish", (target: Database.Database) => void>,
): Promise<void> {
  const targetPath = `${databasePath}.compact`;
  fs.rmSync(targetPath, { force: true });
  const target = new Database(targetPath);
  try {
    target.prepare("ATTACH ? AS source").run(databasePath);
    target.pragma(`page_size = ${target.pragma("source.page_size", { simple: true })}`);
    // The new file is thrown away when anything fails.
    target.pragma("main.journal_mode = MEMORY");
    target.pragma("synchronous = OFF");
    target.pragma("foreign_keys = OFF");
    target.pragma("cache_size = -256000");
    prepare(target);

    const definitions = (type: string) => target.prepare(`
      SELECT name, sql, tbl_name FROM source.sqlite_master
      WHERE type = ? AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
        AND name NOT IN (SELECT name FROM pragma_table_list WHERE schema = 'source' AND type IN ('virtual', 'shadow'))
        AND name NOT IN (SELECT name FROM main.sqlite_master)
    `).all(type) as Array<{ name: string; sql: string; tbl_name: string }>;
    const createIndexes = (table?: string) => {
      for (const index of definitions("index")) {
        if (!table || index.tbl_name === table) target.exec(index.sql);
      }
    };
    for (const { sql } of definitions("table")) target.exec(sql);
    const unchecked = target.transaction(() => copyRows(target, leaveOut, createIndexes))();
    createIndexes();
    target.pragma("foreign_keys = ON");
    for (const key of unchecked) followDelete(target, key);
    finish(target);

    // Ids of removed rows can still be in a queued job, so they are not given out again.
    target.exec("DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM source.sqlite_sequence");
    for (const { sql } of definitions("view")) target.exec(sql);
    ensureSearchIndexes(target);
    for (const { sql } of definitions("trigger")) target.exec(sql);
    ensurePlannerStatistics(target);
    target.pragma(`user_version = ${target.pragma("source.user_version", { simple: true })}`);
    target.exec("DETACH source");

    // All pages in one step, so in one transaction. Readers see the old rows until it commits.
    await target.backup(databasePath, { progress: () => 0x7fffffff });
  } finally {
    target.close();
    fs.rmSync(targetPath, { force: true });
  }
}
