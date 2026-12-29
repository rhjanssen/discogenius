import { ensureEditionBarcodeIndex } from "./database/schema/edition-barcode-index.js";
import Database from "better-sqlite3";
import { createArtworkStateSchema } from "./database/schema/artwork-state.js";
import { BASE_SCHEMA_VERSION } from "./database/schema/version.js";
import { isMainThread } from "node:worker_threads";
import { DB_PATH } from "./services/config/bootstrap.js";
import { restoreRequestedBackup } from "./services/database/database-restore.js";
import { enterWriteGate } from "./services/commands/disk-admission.js";
import { withGlobalSqliteWriteLock } from "./services/commands/worker/sqlite-write-lock.js";

import {
  createCatalogForeignKeyIndexes,
  createCatalogForeignKeyTriggers,
  createCatalogSchema,
} from "./database/schema/catalog.js";
import {
  ensureExtraFileLookupIndexes,
  ensureTrackFileForeignKeyTriggers,
  createMetadataIdentitySchema,
  createExtraFileSchema,
} from "./database/schema/files.js";
import {
  createArtistTopTrackProjectionSchema,
  dropAlbumLibraryProjection,
  createTrackLibraryProjectionSchema,
  ensureTrackLibraryProjection,
} from "./database/schema/projections.js";
import {
  createTrackSearchIndex,
  createCatalogSearchIndex,
  ensureSearchIndexes,
} from "./database/schema/search.js";
import {
  createCommandsSchema,
  createCommandsIndexes,
  createDownloadQueueSchema,
  createCommandFileWorkSchema,
} from "./database/schema/commands.js";
import { migrateFileWorkRestartResume } from "./database/schema/file-work-restart-resume.js";
import { migrateRetagAlbumScheduling } from "./database/schema/retag-album-scheduling.js";
import { migrateDeliveredQuality } from "./database/schema/delivered-quality.js";
import { migrateDeferredEditionRefresh } from "./database/schema/deferred-edition-refresh.js";
import { migrateReleaseTagFields } from "./database/schema/release-tag-fields.js";
import { migrateRelationshipCredits } from "./database/schema/relationship-credits.js";
import { createPlaylistSchema } from "./database/schema/playlists.js";
import { createProviderSearchSchema } from "./database/schema/provider-searches.js";
import { migrateLibraryUserDecisions } from "./database/schema/library-user-decisions.js";
import { migrateDownloadQueueEditionIdentity } from "./database/schema/download-queue-edition-identity.js";
import { ensurePlannerStatistics } from "./database/schema/planner-statistics.js";
import { migrateTrackFileSource } from "./database/schema/track-file-source.js";
import { migrateTrackFileByteFacts } from "./database/schema/track-file-byte-facts.js";
import { migrateUnmappedFileMtime } from "./database/schema/unmapped-file-mtime.js";
import { migrateTrackFileMissingMark } from "./database/schema/track-file-missing-mark.js";
import { createProviderAuthStateSchema, migrateProviderAuthState } from "./database/schema/provider-auth-state.js";
import { createArtistLocaleAliasesSchema, migrateArtistLocaleAliases } from "./database/schema/artist-locale-aliases.js";
import { createRuntimeControlSchema } from "./database/schema/control-plane.js";
import {
  createCanonicalCreditSchemaV41,
  createLibrarySchemaV41,
} from "./database/schema/library-v41.js";
import { getCurrentAppReleaseInfo } from "./services/config/app-release.js";
import { syncLibrariesFromSettings } from "./services/music/library-curation-repository.js";
import { ensureDefaultQualityProfiles } from "./services/music/library-settings-sync.js";
import { readIntEnv } from "./utils/env.js";
import {
  isSqliteWriteGateContended,
  isSqliteWriteMutexHeld,
  registerSqliteWriteHoldBudget,
  withSqliteWriteMutexSync,
} from "./database/sqlite-write-mutex.js";

export const BASELINE_SCHEMA_WRITE_LABEL = "database:create-baseline-schema-v41";
registerSqliteWriteHoldBudget(BASELINE_SCHEMA_WRITE_LABEL, {
  maxHoldMs: 5_000,
  reason: "One-time baseline schema creation runs dozens of DDL statements in a single pass; slow CI runners can exceed the default 250ms per-write budget.",
});

export {
  isSqliteWriteGateContended,
  isSqliteWriteMutexHeld,
};

let _db: Database.Database | null = null;

export function isDatabaseOpen(): boolean {
  return _db != null;
}

/**
 * Compile-time guard ensuring callbacks passed to the SQLite write gate are
 * synchronous. Returning a Promise (or using `async () => ...`) is a type error
 * so no caller can hold the writer mutex across an `await`.
 */
export type SyncWriteWork<T> = () => T extends PromiseLike<unknown> ? never : T;

const SQLITE_BUSY_RETRY_WAITS_MS = [0, 25, 50, 100, 200, 400, 800];

/** Retry a short SQLite write that hit SQLITE_BUSY. Never swallows: the last error is thrown. */
export function retrySqliteBusySync<T>(work: () => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < SQLITE_BUSY_RETRY_WAITS_MS.length; attempt += 1) {
    const waitMs = SQLITE_BUSY_RETRY_WAITS_MS[attempt];
    if (waitMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    try {
      return work();
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/** Async counterpart of retrySqliteBusySync. Used on the admitted write path. */
export async function retrySqliteBusyAsync<T>(work: () => T | Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < SQLITE_BUSY_RETRY_WAITS_MS.length; attempt += 1) {
    const waitMs = SQLITE_BUSY_RETRY_WAITS_MS[attempt];
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      return await work();
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

// SQLite's own timeout only covers writers outside our shared admission queue.
// A synchronous timeout on the HTTP thread would freeze unrelated requests.
export const SQLITE_BUSY_TIMEOUT_MS = isMainThread ? 0 : 1000;

// Record the call site of transactions that block other writers for a second.
// Operators can lower the threshold for profiling or set it to zero to disable.
const WRITE_PROFILE_MS = readIntEnv("DISCOGENIUS_WRITE_PROFILE_MS", 1_000, 0);

function profileWrite<T>(op: () => T): T {
  if (!WRITE_PROFILE_MS) return op();
  const startedAt = Date.now();
  try {
    return op();
  } finally {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= WRITE_PROFILE_MS) {
      const stack = new Error().stack?.split("\n").slice(3, 8).join("\n") ?? "";
      console.warn(`[write-profile] write held ${elapsed}ms\n${stack}`);
    }
  }
}

// Log a slow read with its SQL. On the main thread it blocks every request; on
// a worker it stops the lease heartbeat and keeps the WAL from being reset.
// Lower the threshold to profile, or set it to zero to disable.
const READ_PROFILE_MS = readIntEnv("DISCOGENIUS_READ_PROFILE_MS", 2_000, 0);

function profileRead<T>(source: string, op: () => T): T {
  const startedAt = performance.now();
  try {
    return op();
  } finally {
    const elapsed = performance.now() - startedAt;
    if (elapsed >= READ_PROFILE_MS) {
      const sql = source.replace(/\s+/g, " ").trim().slice(0, 300);
      console.warn(`[read-profile] ${isMainThread ? "main-thread" : "worker"} read held ${Math.round(elapsed)}ms: ${sql}`);
    }
  }
}

export function isSqliteBusyError(error: unknown): boolean {
  return isSqliteBusy(error);
}

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  if (code === "SQLITE_BUSY" || code === "SQLITE_BUSY_SNAPSHOT" || code === "SQLITE_LOCKED") {
    return true;
  }
  const message = (error as { message?: string }).message;
  return typeof message === "string" && /database( table)? is locked/i.test(message);
}

function getDbInstance(): Database.Database {
  if (_db) return _db;

  try {
    console.log(`📁 Database path: ${DB_PATH}`);
    // Here, because some modules read their settings while they load.
    if (isMainThread) restoreRequestedBackup();
    _db = new Database(DB_PATH, { timeout: SQLITE_BUSY_TIMEOUT_MS });
  } catch (error: any) {
    if (process.platform === "win32" || error.code === "ERR_DLOPEN_FAILED") {
      throw new Error(
        `❌ Database execution is unavailable on Windows host because better-sqlite3 was compiled for WSL/Linux.\n` +
        `Please run tests/commands inside WSL (e.g. wsl yarn test) to run database operations.\n` +
        `Original error: ${error.message}`
      );
    }
    throw error;
  }

  const journalMode = "WAL";
  _db.pragma(`journal_mode = ${journalMode}`);
  _db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  _db.pragma("synchronous = NORMAL");
  _db.pragma("cache_size = -64000"); // 64 MB per connection, not a 500 MB budget per worker
  _db.pragma("foreign_keys = ON");
  // Limit retained WAL allocation after a successful reset. This is not a hard
  // size cap: active readers can prevent reset while writers keep appending.
  // The maintenance worker monitors growth and attempts bounded checkpoints.
  _db.pragma("journal_size_limit = 67108864"); // 64 MB
  // A checkpoint copies pages and fsyncs. With autocheckpoint on, whichever
  // commit crosses the page threshold does that work inside the writer mutex,
  // so on a busy disk a one-row UPDATE held it for tens of seconds. The WAL
  // maintenance thread checkpoints instead (services/database/wal-maintenance.ts).
  _db.pragma(`wal_autocheckpoint = ${process.env.DISCOGENIUS_WAL_MAINTENANCE === "0" ? 400 : 0}`);

  return _db;
}

export type DiscogeniusDatabase = Database.Database & {
  /** Execute a read-only deferred WAL snapshot without acquiring the write mutex. */
  readTransaction<T>(fn: () => T): T;
};

export const db = new Proxy({} as any, {
  get(target, prop, receiver) {
    const instance = getDbInstance();
    if (prop === "prepare") {
      // Writes take the shared admission mutex, then a short
      // busy_timeout backstop. Reads don't take the write lock under WAL.
      return (source: string) => {
        const stmt = instance.prepare(source);
        const originalRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) =>
          withSqliteWriteMutexSync(() => originalRun(...args), source)) as typeof stmt.run;
        const originalGet = stmt.get.bind(stmt);
        const originalAll = stmt.all.bind(stmt);
        if (!stmt.readonly) {
          // `INSERT/UPDATE/DELETE ... RETURNING` execute through `.get()` or
          // `.all()`, not `.run()`. Leaving those methods unwrapped let metadata
          // backfill writes race long provider-refresh transactions on another
          // worker connection, which repeatedly failed RescanFolders with
          // SQLITE_BUSY. The statement's SQLite-provided `readonly` flag is the
          // authoritative distinction; parsing SQL text would miss CTEs.
          stmt.get = ((...args: unknown[]) =>
            withSqliteWriteMutexSync(() => originalGet(...args), source)) as typeof stmt.get;
          stmt.all = ((...args: unknown[]) =>
            withSqliteWriteMutexSync(() => originalAll(...args), source)) as typeof stmt.all;
        } else if (READ_PROFILE_MS) {
          stmt.get = ((...args: unknown[]) => profileRead(source, () => originalGet(...args))) as typeof stmt.get;
          stmt.all = ((...args: unknown[]) => profileRead(source, () => originalAll(...args))) as typeof stmt.all;
        }
        return stmt;
      };
    }
    if (prop === "exec") {
      return (source: string) => withSqliteWriteMutexSync(() => instance.exec(source), source);
    }
    if (prop === "readTransaction") {
      return <T>(fn: () => T): T => instance.transaction(fn).deferred();
    }
    if (prop === "transaction") {
      return (fn: any) => {
        const txn = instance.transaction(fn) as any;
        const runImmediate = (...args: any[]) => withSqliteWriteMutexSync(
          () => profileWrite(() => txn.immediate(...args)), "database:transaction",
        );
        const runDeferred = (...args: any[]) => withSqliteWriteMutexSync(
          () => profileWrite(() => txn.deferred(...args)), "database:transaction",
        );
        const runDefault = (...args: any[]) => withSqliteWriteMutexSync(
          () => profileWrite(() => txn.default(...args)), "database:transaction",
        );
        const runExclusive = (...args: any[]) => withSqliteWriteMutexSync(
          () => profileWrite(() => txn.exclusive(...args)), "database:transaction",
        );
        const immediateTxn = (...args: any[]) => runImmediate(...args);
        Object.defineProperties(immediateTxn, {
          default: { value: runDefault },
          deferred: { value: runDeferred },
          immediate: { value: runImmediate },
          exclusive: { value: runExclusive },
          database: { value: txn.database },
        });
        return immediateTxn;
      };
    }
    const value = Reflect.get(instance, prop, receiver);
    if (typeof value === "function") {
      return value.bind(instance);
    }
    return value;
  },
  set(target, prop, value, receiver) {
    const instance = getDbInstance();
    return Reflect.set(instance, prop, value, receiver);
  },
}) as unknown as DiscogeniusDatabase;

export function flushDatabase(checkpointMode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "TRUNCATE") {
  try {
    db.pragma(`wal_checkpoint(${checkpointMode})`);
  } catch (error) {
    console.warn(`⚠️  Failed to checkpoint SQLite WAL (${checkpointMode}):`, error);
  }
}

export function closeDatabase() {
  if (!_db) return;
  flushDatabase();
  try {
    _db.close();
  } catch (error) {
    console.warn("⚠️  Failed to close SQLite database cleanly:", error);
  } finally {
    _db = null;
  }
}

/**
 * How long one chunk may keep adding items before it commits. Well under the
 * writer hold budget, because the item that crosses it still has to finish.
 */
const CHUNK_TIME_LIMIT_MS = 100;

/** Commit items from `start` in one transaction; returns the index after the last one. */
function writeChunk<T>(
  items: readonly T[],
  perItem: (item: T, index: number) => void,
  start: number,
  size: number,
): number {
  return db.transaction(() => {
    const deadline = performance.now() + CHUNK_TIME_LIMIT_MS;
    const end = Math.min(items.length, start + size);
    let index = start;
    do {
      perItem(items[index], index);
      index += 1;
    } while (index < end && performance.now() < deadline);
    return index;
  })() as number;
}

/**
 * `runChunkedWrite`, taking the writer gate per chunk instead of once for the
 * whole batch, so peers interleave between chunks instead of waiting it out.
 */
export async function runGatedChunkedWrite<T>(
  items: readonly T[],
  perItem: (item: T, index: number) => void,
  chunkSize: number = 50,
  label = "unlabelled-chunked",
): Promise<number> {
  const size = Math.max(1, chunkSize);
  for (let next = 0; next < items.length;) {
    const start = next;
    next = await withSqliteWriteGate(() => writeChunk(items, perItem, start, size), label);
    if (next < items.length) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return items.length;
}

/**
 * Serialize a SQLite write section against every other writer in the process.
 * Network and file work must stay outside the gate.
 */
export async function withSqliteWriteGate<T>(
  work: SyncWriteWork<T>,
  /** Names this write section in the write-lock diagnostics. Always pass one. */
  label = "unlabelled",
): Promise<T> {
  // A free lock is granted at once. The caller may still write something directly
  // in this turn, and would then find the database locked by its own request.
  await Promise.resolve();
  // Folder lock, then HDD permit, then this gate. enterWriteGate refuses the
  // gate while a permit is held.
  return enterWriteGate(() => withGlobalSqliteWriteLock(work, undefined, label));
}

/** Test-only helper for simulating a held write gate across an await barrier. */
export async function withSqliteWriteGateAsyncForTests<T>(
  work: () => Promise<T>,
  label = "test:async-gate-hold",
): Promise<T> {
  return enterWriteGate(() => withGlobalSqliteWriteLock(work, undefined, label));
}

/**
 * Delete rows by ID list in a single transaction.
 */
export function batchDelete(table: string, ids: Array<string | number>): number {
  if (ids.length === 0) return 0;
  const stmt = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
  const run = db.transaction(() => {
    let total = 0;
    for (const id of ids) {
      total += stmt.run(id).changes;
    }
    return total;
  });
  return run();
}

// Re-exported so existing importers of database.js keep working; the value
// lives in its own module because two release-hardening scripts open the
// database file directly and must agree without importing this one.
export { BASE_SCHEMA_VERSION };

function getUserTableCount(): number {
  const row = db.prepare(`
    SELECT COUNT(*) as count
    FROM sqlite_master
    WHERE type = 'table'
      AND name NOT LIKE 'sqlite_%'
  `).get() as { count: number };
  return Number(row.count || 0);
}

function assertDatabaseVersionCanStart(): void {
  const fromVersion = db.pragma("user_version", { simple: true }) as number;
  const userTableCount = getUserTableCount();
  if (fromVersion === 0 && userTableCount === 0) {
    return;
  }

  if (fromVersion !== BASE_SCHEMA_VERSION) {
    throw new Error(
      `Database schema ${fromVersion || "unversioned"} is not supported by this build. ` +
      `Reset the runtime database so Discogenius can create a clean schema ${BASE_SCHEMA_VERSION} database.`,
    );
  }
}

function stampSchemaVersion(): void {
  const fromVersion = db.pragma("user_version", { simple: true }) as number;
  if (fromVersion === 0) {
    console.log(`🛠️  Baseline schema at version ${BASE_SCHEMA_VERSION} (PRAGMA user_version=${BASE_SCHEMA_VERSION}).`);
    db.pragma(`user_version = ${BASE_SCHEMA_VERSION}`);
  }
}

function runStartupIntegrityCheck(): void {
  const startupIntegrityCheck = String(process.env.DISCOGENIUS_STARTUP_INTEGRITY_CHECK || "off").toLowerCase();
  if (startupIntegrityCheck === "quick" || startupIntegrityCheck === "full") {
    const pragmaName = startupIntegrityCheck === "full" ? "integrity_check" : "quick_check";
    const integrityResult = db.pragma(pragmaName, { simple: true }) as string;
    if (integrityResult !== "ok") {
      console.error(`🚨 Database ${pragmaName} failed: ${integrityResult}`);
      console.error("   The database may be corrupted. Consider restoring from a backup.");
    }
  } else {
    console.log("[SQLite] Startup integrity check skipped. Set DISCOGENIUS_STARTUP_INTEGRITY_CHECK=quick or full to run one at boot.");
  }

}

export function initDatabase() {
  console.log("🗄️  Initializing database schema...");
  assertDatabaseVersionCanStart();

  const currentVersion = db.pragma("user_version", { simple: true }) as number;
  const isEmptyDatabase = currentVersion === 0 && getUserTableCount() === 0;

  if (isEmptyDatabase) {
    // Fresh database: build the schema-41 baseline in one coherent pass,
    // stamp the version, then seed defaults.
    createBaselineSchemaV41();
    stampSchemaVersion();
    runStartupIntegrityCheck();
    console.log("✅ Database schema initialized");
  } else {
    // Existing schema-41 database: open only, then add additive wait-queue
    // objects that a schema-43 catalog created before this table may lack.
    runStartupIntegrityCheck();
    console.log(`✅ Opened existing schema ${BASE_SCHEMA_VERSION} database`);
  }

  // Durable runtime work records are additive command-queue objects, not a
  // second catalogue schema or a compatibility writer.
  createCommandFileWorkSchema(db, { ifNotExists: true });
  migrateFileWorkRestartResume(db);
  // Columns only. user_version stays 46 so a running or queued RetagArtist
  // is not reset. Existing plans stay plan_complete = 1 and resume at cursor.
  migrateRetagAlbumScheduling(db);
  migrateDeliveredQuality(db);
  migrateTrackFileSource(db);
  migrateTrackFileByteFacts(db);
  migrateUnmappedFileMtime(db);
  migrateTrackFileMissingMark(db);
  // New table + config marker only. user_version stays 46 so a running
  // RetagArtist is not reset.
  migrateProviderAuthState(db);
  migrateArtistLocaleAliases(db);
  // Nullable AlbumEditions columns for Picard catalog number, ASIN, script,
  // and language. user_version stays 46.
  migrateReleaseTagFields(db);
  // Nullable AlbumEditions columns for deferred catalog refreshes. user_version stays 46.
  migrateDeferredEditionRefresh(db);
  // Relationship-credit tables only. user_version stays 46 so a queued
  // RetagArtist is not reset.
  migrateRelationshipCredits(db);
  // Decision column + exclusion/outcome tables. user_version stays 46.
  migrateLibraryUserDecisions(db);
  createPlaylistSchema(db);
  createProviderSearchSchema(db);
  createArtworkStateSchema(db);
  ensureDownloadQueueSchema();
  // One album row per library+edition, DB-enforced. user_version stays 46.
  migrateDownloadQueueEditionIdentity(db);
  ensureLibraryLookupIndexes();
  ensureTrackFileForeignKeyTriggers(db);
  ensurePlannerStatistics(db);
  ensureEditionBarcodeIndex(db);
  ensureLibraryProjections();
  const rebuiltSearchIndexes = ensureSearchIndexes(db);
  if (rebuiltSearchIndexes.length > 0) {
    console.log(`[SQLite] Rebuilt derived search indexes: ${rebuiltSearchIndexes.join(", ")}`);
  }
  initializeDefaultData();
}

/**
 * Indexes earlier versions created. On a column with almost one value for
 * every row (`file_type`, `library_slot`) SQLite still prefers the index over
 * one that finds the album or artist, and then reads the whole table. The
 * others were unused or a prefix of another index, and every write paid for them.
 */
const RETIRED_INDEXES = [
  "idx_track_files_file_type", "idx_track_files_slot_type", "idx_track_files_quality",
  "idx_track_files_library_root", "idx_track_files_fingerprint", "idx_track_files_acoustid_id",
  "idx_albums_library_release_date",
  "idx_commands_status", "idx_commands_name", "idx_commands_priority",
  "idx_commands_status_priority", "idx_commands_queue_order", "idx_commands_worker_id",
  "idx_download_queue_command_id", "idx_provider_items_entity_title",
  "idx_recordings_artist_mbid",
  "idx_provider_items_type", "idx_provider_release_members_release", "idx_track_files_path",
  "idx_provider_audio_variants_item", "idx_provider_track_matches_item", "idx_tracks_album_release_mbid",
  "idx_library_releases_library", "idx_acquisition_tracks_plan", "idx_download_queue_album_id",
  "idx_track_files_canonical_artist", "idx_track_files_root_labels",
];

function ensureIndexDefinition(name: string, createSql: string): void {
  const normalize = (sql: string) => sql.replace(/\s+/g, " ").replace(/;$/, "").trim();
  const existing = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
  ).get(name) as { sql: string | null } | undefined;
  if (existing?.sql && normalize(existing.sql) === normalize(createSql)) {
    return;
  }
  db.transaction(() => {
    db.exec(`DROP INDEX IF EXISTS ${name};\n${createSql};`);
  })();
}

/**
 * Additive indexes for existing schema-43 catalogs. Fresh databases already
 * get these from createLibrarySchemaV41(); IF NOT EXISTS keeps open-existing
 * startups from failing and from rebuilding the catalog.
 */
function ensureLibraryLookupIndexes(): void {
  db.exec(RETIRED_INDEXES.map((index) => `DROP INDEX IF EXISTS ${index};`).join("\n"));
  db.exec("DROP TABLE IF EXISTS MediaCoverProxyCache");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_track_files_artist_size
      ON TrackFiles(canonical_artist_mbid, file_type, file_size);
    CREATE INDEX IF NOT EXISTS idx_track_files_videos
      ON TrackFiles(recording_id, id) WHERE file_type = 'video';
    CREATE INDEX IF NOT EXISTS idx_recordings_isrcs
      ON Recordings(id, isrcs) WHERE isrcs IS NOT NULL AND isrcs <> '[]';
    CREATE INDEX IF NOT EXISTS idx_recordings_artist_title
      ON Recordings(artist_mbid, is_video, title COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_library_artists_path
      ON LibraryArtists(path, library_id);
    CREATE INDEX IF NOT EXISTS idx_library_artists_path_folded
      ON LibraryArtists(path COLLATE NOCASE, library_id);
    CREATE INDEX IF NOT EXISTS idx_library_albums_release_group
      ON LibraryAlbums(release_group_id);
    CREATE INDEX IF NOT EXISTS idx_acquisition_sources_match
      ON AcquisitionPlanSources(provider_edition_match_id);
    CREATE INDEX IF NOT EXISTS idx_acquisition_tracks_variant
      ON AcquisitionPlanTracks(provider_audio_variant_id);
    CREATE INDEX IF NOT EXISTS idx_acquisition_tracks_track
      ON AcquisitionPlanTracks(track_id);
    CREATE INDEX IF NOT EXISTS idx_download_queue_plan
      ON DownloadQueue(plan_id);
    CREATE INDEX IF NOT EXISTS idx_download_queue_standalone_recording
      ON DownloadQueue(json_extract(payload, '$.canonicalRecordingMbid')) WHERE plan_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_download_queue_standalone_recording_id
      ON DownloadQueue(CAST(json_extract(payload, '$.canonicalRecordingId') AS TEXT)) WHERE plan_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_download_queue_standalone_track
      ON DownloadQueue(json_extract(payload, '$.canonicalTrackMbid')) WHERE plan_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_download_queue_standalone_track_id
      ON DownloadQueue(CAST(json_extract(payload, '$.canonicalTrackId') AS TEXT)) WHERE plan_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_commands_live_acquisition_plan
      ON commands(CAST(json_extract(payload, '$.acquisitionPlanId') AS INTEGER))
      WHERE status IN ('queued', 'started');
    CREATE INDEX IF NOT EXISTS idx_track_files_source_variant
      ON TrackFiles(source_audio_variant_id);
    CREATE INDEX IF NOT EXISTS idx_track_files_normalized_path
      ON TrackFiles(REPLACE(file_path, '\\', '/'));
    CREATE INDEX IF NOT EXISTS idx_track_files_normalized_path_folded
      ON TrackFiles(LOWER(REPLACE(file_path, '\\', '/')));
    CREATE INDEX IF NOT EXISTS idx_track_files_relative_path_folded
      ON TrackFiles(LOWER(REPLACE(relative_path, '\\', '/')));
    CREATE INDEX IF NOT EXISTS idx_metadata_files_relative_path_folded
      ON MetadataFiles(LOWER(REPLACE(relative_path, '\\', '/')));
    CREATE INDEX IF NOT EXISTS idx_lyric_files_relative_path_folded
      ON LyricFiles(LOWER(REPLACE(relative_path, '\\', '/')));
    CREATE INDEX IF NOT EXISTS idx_extra_files_relative_path_folded
      ON ExtraFiles(LOWER(REPLACE(relative_path, '\\', '/')));
    CREATE INDEX IF NOT EXISTS idx_track_files_provider_item
      ON TrackFiles(provider_item_id);
    CREATE INDEX IF NOT EXISTS idx_library_editions_edition
      ON LibraryEditions(edition_id);
    CREATE INDEX IF NOT EXISTS idx_acquisition_plans_catalog_edition
      ON AcquisitionPlans(edition_id);
    CREATE INDEX IF NOT EXISTS idx_artist_top_tracks_recording
      ON ArtistTopTracks(recording_id);
    CREATE INDEX IF NOT EXISTS idx_artist_top_tracks_track
      ON ArtistTopTracks(track_id);
    CREATE INDEX IF NOT EXISTS idx_library_videos_inline_track_fk
      ON LibraryVideos(inline_track_id);
    CREATE INDEX IF NOT EXISTS idx_provider_items_checked_artists
      ON ProviderItems(title COLLATE NOCASE)
      WHERE entity_type = 'artist' AND (checked_at IS NOT NULL OR availability != 'unknown');
    CREATE INDEX IF NOT EXISTS idx_track_files_artist_metadata
      ON TrackFiles(artist_metadata_id);
    CREATE INDEX IF NOT EXISTS idx_track_files_artist_audio
      ON TrackFiles(artist_metadata_id)
      WHERE file_class = 'audio' OR file_type = 'track';
    CREATE INDEX IF NOT EXISTS idx_tracks_edition_recording
      ON Tracks(album_edition_id, recording_id);
    CREATE INDEX IF NOT EXISTS idx_tracks_title
      ON Tracks(title, mbid);
    CREATE INDEX IF NOT EXISTS idx_tracks_updated
      ON Tracks(updated_at, id);
    CREATE INDEX IF NOT EXISTS idx_albums_title
      ON Albums(title, id);
    CREATE INDEX IF NOT EXISTS idx_albums_popularity
      ON Albums(COALESCE(popularity, 0) DESC, id);
    CREATE INDEX IF NOT EXISTS idx_albums_release_date
      ON Albums((first_release_date IS NULL), first_release_date DESC, id);
    CREATE INDEX IF NOT EXISTS idx_download_queue_plan
      ON DownloadQueue(plan_id);
    CREATE INDEX IF NOT EXISTS idx_download_queue_edition
      ON DownloadQueue(edition_id, library_id);
    CREATE INDEX IF NOT EXISTS idx_download_queue_unclaimed_provider
      ON DownloadQueue(LOWER(COALESCE(provider, ''))) WHERE command_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_download_queue_upgrades
      ON DownloadQueue(command_id, queue_order)
      WHERE json_valid(payload) AND json_extract(payload, '$.reason') = 'upgrade';
    CREATE INDEX IF NOT EXISTS idx_commands_download_history
      ON commands(REPLACE(SUBSTR(COALESCE(completed_at, updated_at, started_at, created_at), 1, 19), 'T', ' ') DESC, id DESC)
      WHERE name IN ('DownloadAlbum', 'DownloadTrack', 'DownloadVideo', 'ImportDownload')
        AND status IN ('completed', 'failed', 'cancelled');
    CREATE INDEX IF NOT EXISTS idx_commands_finished
      ON commands(datetime(COALESCE(completed_at, started_at, created_at)) DESC, id DESC)
      WHERE status IN ('completed', 'failed', 'cancelled');
    CREATE INDEX IF NOT EXISTS idx_commands_active
      ON commands(name, status, retry_after, created_at, lease_expires_at, last_progress_at, heartbeat_at, blocked_reason)
      WHERE status IN ('queued', 'started');
    CREATE INDEX IF NOT EXISTS idx_commands_active_monitoring
      ON commands(name)
      WHERE status IN ('queued', 'started') AND json_valid(payload) AND json_extract(payload, '$.monitoringCycle') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_file_mutation_journal_recovery_error
      ON FileMutationJournal(id) WHERE recovery_error IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_cleanup_journal_recovery_error
      ON LibraryCleanupJournal(id) WHERE recovery_error IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_artwork_mutation_journal_recovery_error
      ON ArtworkMutationJournal(id) WHERE recovery_error IS NOT NULL;
  `);
  // Partial-index predicates (`name`, `status`, `json_valid(payload)`) must also
  // appear in the index key so SQLite proves COVERING INDEX without SeekRowid
  // into multi-MB commands.payload overflow blobs.
  ensureIndexDefinition(
    "idx_commands_failed",
    `CREATE INDEX idx_commands_failed
      ON commands(status, name, completed_at, updated_at, json_valid(payload), ref_id, json_extract(payload, '$.downloadState.state'))
      WHERE status = 'failed' AND json_valid(payload)`,
  );
  ensureIndexDefinition(
    "idx_commands_album_outcome",
    `CREATE INDEX idx_commands_album_outcome
      ON commands(name, status, completed_at, updated_at, json_valid(payload), json_extract(payload, '$.releaseGroupMbid'), json_extract(payload, '$.albumId'), json_extract(payload, '$.libraryId'))
      WHERE name = 'DownloadAlbum' AND json_valid(payload)`,
  );
  ensureExtraFileLookupIndexes(db);
  ensureLibraryFileCounters(db);
}

export function ensureLibraryFileCounters(schemaDb: Database.Database): void {
  schemaDb.exec(`
    CREATE TABLE IF NOT EXISTS LibraryFileCounters (
      singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      file_count INTEGER NOT NULL DEFAULT 0,
      total_size_bytes INTEGER NOT NULL DEFAULT 0
    );

    CREATE TRIGGER IF NOT EXISTS trg_track_files_counter_insert
    AFTER INSERT ON TrackFiles
    BEGIN
      UPDATE LibraryFileCounters
      SET file_count = file_count + 1,
          total_size_bytes = total_size_bytes + COALESCE(NEW.file_size, 0)
      WHERE singleton_id = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_track_files_counter_delete
    AFTER DELETE ON TrackFiles
    BEGIN
      UPDATE LibraryFileCounters
      SET file_count = MAX(0, file_count - 1),
          total_size_bytes = MAX(0, total_size_bytes - COALESCE(OLD.file_size, 0))
      WHERE singleton_id = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_track_files_counter_update_size
    AFTER UPDATE OF file_size ON TrackFiles
    WHEN COALESCE(OLD.file_size, 0) != COALESCE(NEW.file_size, 0)
    BEGIN
      UPDATE LibraryFileCounters
      SET total_size_bytes = MAX(0, total_size_bytes - COALESCE(OLD.file_size, 0) + COALESCE(NEW.file_size, 0))
      WHERE singleton_id = 1;
    END;
  `);
  if (schemaDb.prepare("SELECT 1 FROM LibraryFileCounters").get()) return;
  schemaDb.exec(`
    INSERT INTO LibraryFileCounters (singleton_id, file_count, total_size_bytes)
    SELECT 1, COUNT(*), COALESCE(SUM(file_size), 0) FROM TrackFiles
  `);
}


function ensureLibraryProjections(): void {
  dropAlbumLibraryProjection(db);
  ensureTrackLibraryProjection(db);
}

const DOWNLOAD_QUEUE_CUTOVER_KEY = "download_queue.wait_table_cutover";

/**
 * Additive wait-queue objects plus a one-shot wipe of fat queued Download*
 * command rows. Schema 43 has no migration ladder; this is safe on an existing
 * catalog because it only creates a new table and deletes command backlog the
 * operator agreed to drop. DownloadMissing / manual queue refill the wait table.
 */
function ensureDownloadQueueSchema(): void {
  createDownloadQueueSchema(db, { ifNotExists: true });
  // A download of an edition that is no longer chosen can never start.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_library_editions_waiting_download_delete
    AFTER DELETE ON LibraryEditions
    BEGIN
      DELETE FROM DownloadQueue
      WHERE library_id = OLD.library_id AND edition_id = OLD.edition_id AND command_id IS NULL;
    END;
  `);

  const alreadyCutOver = db.prepare(`
    SELECT 1 AS present FROM config WHERE key = ?
  `).get(DOWNLOAD_QUEUE_CUTOVER_KEY) as { present?: number } | undefined;
  if (alreadyCutOver) {
    // The one-shot already ran; still drop queued Download* rows that are not
    // claimed wait items (pause/cutover leftovers that would age /health).
    db.exec(`
      UPDATE DownloadQueue
      SET command_id = NULL, claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE command_id IN (
        SELECT id FROM commands
        WHERE name IN ('DownloadTrack', 'DownloadVideo', 'DownloadAlbum')
          AND status = 'queued'
      );
      DELETE FROM commands
      WHERE name IN ('DownloadTrack', 'DownloadVideo', 'DownloadAlbum')
        AND status = 'queued'
        AND id NOT IN (
          SELECT command_id FROM DownloadQueue WHERE command_id IS NOT NULL
        );
    `);
    return;
  }

  const wiped = db.prepare(`
    DELETE FROM commands
    WHERE name IN ('DownloadTrack', 'DownloadVideo', 'DownloadAlbum')
      AND status IN ('queued', 'started', 'failed')
      AND (
        id NOT IN (
          SELECT command_id FROM DownloadQueue WHERE command_id IS NOT NULL
        )
      )
  `).run();
  db.prepare(`
    INSERT INTO config (key, value, description, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `).run(
    DOWNLOAD_QUEUE_CUTOVER_KEY,
    String(wiped.changes ?? 0),
    "One-shot replacement of fat queued Download* commands with DownloadQueue wait rows",
  );
  if ((wiped.changes ?? 0) > 0) {
    console.log(`[SQLite] Wait-queue cutover removed ${wiped.changes} leftover download commands.`);
  }
}

/**
 * Create the complete schema-41 baseline: every table, index, trigger and FTS
 * object, using plain CREATE statements (no IF NOT EXISTS). Only ever runs
 * against a verified-empty database, so ordering and uniqueness are guaranteed.
 * Parents are created before children where trigger/index bodies depend on them.
 */
export function createBaselineSchemaV41(schemaDb: Database.Database = db): void {
  withSqliteWriteMutexSync(() => {
    createBaselineSchemaV41Body(schemaDb);
  }, BASELINE_SCHEMA_WRITE_LABEL);
}

function createBaselineSchemaV41Body(schemaDb: Database.Database): void {
  // ====================================================================
  // TRACKFILES TABLE (Local file tracking; file inventory)
  // Catalog identity is ArtistMetadata (created below). Membership is
  // LibraryArtists. Files keep library_id + artist_metadata_id and must
  // not FK LibraryArtists: unmonitor/pause leave inventory in place.
  // ====================================================================
  schemaDb.exec(`
    CREATE TABLE TrackFiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT, -- Internal file ID
      
      -- Catalog artist this file belongs to. Not a LibraryArtists FK.
      artist_metadata_id INTEGER,

      -- MusicBrainz identity captured when the file was imported/downloaded
      canonical_artist_mbid TEXT,
      canonical_release_group_mbid TEXT,
      canonical_release_mbid TEXT,
      canonical_track_mbid TEXT,
      canonical_recording_mbid TEXT,

      -- Catalog integer FKs (files link straight to catalog rows;
      -- recording_id covers mbid-less provider videos too)
      release_group_id INTEGER REFERENCES Albums(id) ON DELETE SET NULL,
      album_edition_id INTEGER REFERENCES AlbumEditions(id) ON DELETE SET NULL,
      track_id INTEGER REFERENCES Tracks(id) ON DELETE SET NULL,
      recording_id INTEGER REFERENCES Recordings(id) ON DELETE SET NULL,

      -- Provider resource that produced or owns this file
      provider TEXT,
      provider_entity_type TEXT,
      provider_id TEXT,
      -- Internal provider-resource identity. A provider_id alone is unique only
      -- within (provider, entity_type), so the triple above is a snapshot and
      -- THIS is the resolvable link. Nullable: a manually imported file need not
      -- have any provider resource at all.
      provider_item_id INTEGER,
      source_provider TEXT,
      library_slot TEXT NOT NULL DEFAULT 'stereo',                 -- stereo, spatial, video
      library_id INTEGER,
      source_audio_variant_id INTEGER,
      
      -- File Location
      file_path TEXT NOT NULL UNIQUE,    -- Absolute path to the file in library
      relative_path TEXT NOT NULL,       -- Path relative to library root (for portability)
      library_root TEXT NOT NULL,        -- Which library root: stereo, spatial, video
      
      -- File Metadata
      filename TEXT NOT NULL,            -- Just the filename with extension
      extension TEXT NOT NULL,           -- File extension (flac, mp3, mp4, etc)
      file_size INT,                     -- File size in bytes
      file_hash TEXT,                    -- MD5/SHA hash for integrity checking
      managed_tag_fingerprint TEXT,     -- Last written managed-tag fingerprint. Null means the file has not been stamped.
      duration INT,                      -- Duration in seconds (from file metadata)
      bitrate INT,                       -- Bitrate in kbps
      sample_rate INT,                   -- Sample rate in Hz (e.g. 44100, 96000)
      bit_depth INT,                     -- Bit depth (16, 24, etc)
      channels INT,                      -- Number of audio channels
      codec TEXT,                        -- Audio codec (FLAC, AAC, etc)
      video_codec TEXT,                  -- Video stream codec when file_type=video (h264, hevc, av1, …)
      width INT,                         -- Video frame width (pixels); null for audio-only
      height INT,                        -- Video frame height (pixels); null for audio-only
      
      -- Content Type
      file_type TEXT NOT NULL,           -- track, video, cover, video_cover, video_thumbnail, bio, review, lyrics
      quality TEXT,                      -- LOSSLESS, HIRES_LOSSLESS, DOLBY_ATMOS, etc
      file_class TEXT,
      source_quality TEXT,
      imported_quality TEXT,
      
      -- Naming & Organization
      naming_template TEXT,              -- Template used when file was created
      expected_path TEXT,                -- Path the file should have based on current naming template
      needs_rename BOOLEAN DEFAULT 0,    -- Flag if file_path != expected_path
      
      -- Import & Source Data
      original_filename TEXT,            -- Original filename before rename/import (Scene Name)
      release_group TEXT,                -- Release group extracted from original filename
      fingerprint TEXT,                  -- AcoustID/Chromaprint fingerprint for audio matching
      acoustid_id TEXT,                  -- AcoustID result ID for imported audio
      fingerprint_duration INT,          -- Duration returned by fpcalc
      -- EBU R128 ReplayGain 2.0 measured from this file's audio (dB / linear
      -- sample peak). Cleared when the file's bytes are replaced.
      replaygain_track_gain REAL,
      replaygain_track_peak REAL,
      replaygain_album_gain REAL,
      replaygain_album_peak REAL,

      
      -- Timestamps
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,               -- When file record was created
      modified_at DATETIME,              -- File system modified time
      verified_at DATETIME,              -- Last time file existence was verified
      
      FOREIGN KEY(artist_metadata_id) REFERENCES ArtistMetadata(id) ON DELETE SET NULL,
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE,
      FOREIGN KEY(provider_item_id) REFERENCES ProviderItems(id) ON DELETE SET NULL,
      FOREIGN KEY(source_audio_variant_id) REFERENCES ProviderItemAudioVariants(id) ON DELETE SET NULL
    )
  `);

  createMetadataIdentitySchema(schemaDb);
  createCatalogSchema(schemaDb);
  createCanonicalCreditSchemaV41(schemaDb);
  createCommandsSchema(schemaDb);
  createProviderAuthStateSchema(schemaDb);
  createArtistLocaleAliasesSchema(schemaDb);
  createCommandFileWorkSchema(schemaDb);
  createRuntimeControlSchema(schemaDb);
  createLibrarySchemaV41(schemaDb);

  schemaDb.exec(`
    CREATE TABLE ArtistStatistics (
      library_id INTEGER NOT NULL,
      artist_metadata_id INTEGER NOT NULL,
      artist_mbid TEXT,
      album_count INTEGER NOT NULL DEFAULT 0,
      monitored_album_count INTEGER NOT NULL DEFAULT 0,
      downloaded_album_count INTEGER NOT NULL DEFAULT 0,
      track_count INTEGER NOT NULL DEFAULT 0,
      monitored_track_count INTEGER NOT NULL DEFAULT 0,
      track_file_count INTEGER NOT NULL DEFAULT 0,
      video_count INTEGER NOT NULL DEFAULT 0,
      size_on_disk INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (library_id, artist_metadata_id),
      FOREIGN KEY(library_id) REFERENCES Libraries(id) ON DELETE CASCADE,
      FOREIGN KEY(artist_metadata_id) REFERENCES ArtistMetadata(id) ON DELETE CASCADE
    )
  `);

  createArtistTopTrackProjectionSchema(schemaDb);
  createTrackLibraryProjectionSchema(schemaDb);
  createExtraFileSchema(schemaDb);
  createPlaylistSchema(schemaDb);
  createProviderSearchSchema(schemaDb);
  createArtworkStateSchema(schemaDb);
  ensureTrackFileForeignKeyTriggers(schemaDb);

  // ====================================================================
  // UNMAPPED FILES TABLE (local files not mapped to canonical metadata/provider evidence)
  // ====================================================================
  schemaDb.exec(`
    CREATE TABLE UnmappedFiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      
      file_path TEXT NOT NULL UNIQUE,    -- Absolute path to the file
      relative_path TEXT NOT NULL,       -- Path relative to library root
      library_root TEXT NOT NULL,        -- Which library: music, spatial, videos
      
      filename TEXT NOT NULL,
      extension TEXT NOT NULL,
      file_size INT,
      file_mtime_ms REAL,
      duration INT,
      bitrate INT,
      sample_rate INT,
      bit_depth INT,
      channels INT,
      codec TEXT,
      
      -- Discovery Data
      detected_artist TEXT,              -- Guessed artist name from folder structure
      detected_album TEXT,               -- Guessed album name from folder structure
      detected_track TEXT,               -- Guessed track title or ID3 tag
      audio_quality TEXT,                -- Audio quality (e.g. 24-BIT 44.1KHZ FLAC)
      reason TEXT,                       -- "No matching provider track", "Ignored by user", etc.
      
      ignored BOOLEAN DEFAULT 0,         -- If 1, hide from UI and don't try to map
      
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  createCatalogForeignKeyIndexes(schemaDb);
  createCatalogForeignKeyTriggers(schemaDb);
  createTrackSearchIndex(schemaDb);
  createCatalogSearchIndex(schemaDb);

  // ====================================================================
  // INDEXES
  // ====================================================================
  createCommandsIndexes(schemaDb);

  // Library file indexes
  schemaDb.exec(`CREATE INDEX idx_track_files_needs_rename ON TrackFiles(needs_rename)`);
  schemaDb.exec(`CREATE INDEX idx_track_files_artist_size ON TrackFiles(canonical_artist_mbid, file_type, file_size)`);
  schemaDb.exec(`CREATE INDEX idx_track_files_canonical_release_group ON TrackFiles(canonical_release_group_mbid, library_slot)`);
  schemaDb.exec(`CREATE INDEX idx_track_files_canonical_release ON TrackFiles(canonical_release_mbid)`);
  schemaDb.exec(`CREATE INDEX idx_track_files_provider_resource ON TrackFiles(provider, provider_entity_type, provider_id)`);
  schemaDb.exec(`CREATE INDEX idx_track_files_expected_path ON TrackFiles(expected_path)`);
  schemaDb.exec(`CREATE INDEX idx_track_files_provider_id_type_slot ON TrackFiles(provider_id, file_type, library_slot)`);
  schemaDb.exec("CREATE INDEX idx_artist_statistics_mbid ON ArtistStatistics(artist_mbid)");
  schemaDb.exec("CREATE INDEX idx_artist_statistics_metadata ON ArtistStatistics(artist_metadata_id, library_id)");

  schemaDb.exec(`CREATE INDEX idx_metadata_identity_status_status ON metadata_identity_status(status, updated_at DESC)`);

  // Foreign key and lookup performance indexes
  schemaDb.exec("CREATE INDEX idx_mb_releases_artist_mbid ON AlbumEditions(artist_mbid)");
  schemaDb.exec("CREATE INDEX idx_mb_tracks_recording_mbid ON Tracks(recording_mbid)");
  schemaDb.exec("CREATE INDEX idx_track_files_artist_metadata ON TrackFiles(artist_metadata_id)");
  schemaDb.exec("CREATE INDEX idx_tracks_edition_recording ON Tracks(album_edition_id, recording_id)");
  schemaDb.exec("CREATE INDEX idx_tracks_title ON Tracks(title, mbid)");
  schemaDb.exec("CREATE INDEX idx_tracks_updated ON Tracks(updated_at, id)");
  schemaDb.exec("CREATE INDEX idx_albums_release_date ON Albums((first_release_date IS NULL), first_release_date DESC, id)");
  ensureLibraryFileCounters(schemaDb);
}

function recordDatabaseVersionState() {
  const releaseInfo = getCurrentAppReleaseInfo();
  const appVersion = releaseInfo.version;
  const apiVersion = releaseInfo.apiVersion;
  const schemaUserVersion = db.pragma("user_version", { simple: true }) as number;
  const schemaVersion = String(schemaUserVersion);

  const insertConfig = db.prepare(`
    INSERT OR IGNORE INTO config (key, value, description)
    VALUES (?, ?, ?)
  `);

  const upsertConfig = db.prepare(`
    INSERT INTO config (key, value, description)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      description = excluded.description,
      updated_at = CURRENT_TIMESTAMP
  `);

  db.exec("BEGIN");
  try {
    insertConfig.run(
      "runtime.first_seen_app_version",
      appVersion,
      "First Discogenius app version that initialized this database"
    );

    upsertConfig.run(
      "runtime.current_app_version",
      appVersion,
      "Most recent Discogenius app version that started against this database"
    );

    upsertConfig.run(
      "runtime.current_api_version",
      apiVersion,
      "Most recent Discogenius API package version that started against this database"
    );

    upsertConfig.run(
      "runtime.current_schema_version",
      schemaVersion,
      "Current Discogenius schema version"
    );

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function initializeDefaultData() {
  // Stereo quality ladder + Spatial/Video profiles. Settings.audio_quality picks
  // which stereo profile the fixed Stereo library uses (see library-settings-sync).
  console.log("📋 Ensuring default quality profiles...");
  ensureDefaultQualityProfiles(db);

  // Initialize default config
  const configDefaults = [
    { key: "import.allow_fingerprinting", value: "always", description: "When to use fingerprinting: never, new_files, always" },
    { key: "import.fingerprint_cache_minutes", value: "30", description: "Minutes to cache fingerprints" },
    { key: "quality.upgrade_automatically", value: "true", description: "Automatically download better quality versions" },
    { key: "quality.min_bitrate", value: "320", description: "Minimum bitrate for lossy formats (kbps)" },
    { key: "quality.min_sample_rate", value: "44100", description: "Minimum sample rate (Hz)" },
    { key: "quality.prefer_24bit", value: "true", description: "Prefer 24-bit over 16-bit" },
    { key: "sidecars.download_artist_images", value: "true", description: "Download artist images" },
    { key: "sidecars.download_album_covers", value: "true", description: "Download album covers" },
    { key: "sidecars.replace_low_res_covers", value: "true", description: "Replace low resolution covers" },
    { key: "sidecars.min_cover_resolution", value: "1000", description: "Minimum cover resolution (px)" },
    { key: "sidecars.download_lyrics", value: "true", description: "Download lyrics files" },
    { key: "sidecars.download_bios", value: "true", description: "Download artist biographies" },
    { key: "sidecars.download_reviews", value: "true", description: "Download album reviews" }
  ];

  const insertConfig = db.prepare(`
    INSERT OR IGNORE INTO config (key, value, description)
    VALUES (?, ?, ?)
  `);

  for (const { key, value, description } of configDefaults) {
    insertConfig.run(key, value, description);
  }

  // Config defaults land before this so Settings → library mapping is available.
  syncLibrariesFromSettings(db);

  recordDatabaseVersionState();

  console.log("✅ Default configuration initialized");
}
