import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { BASE_SCHEMA_VERSION } from "../../database/schema/version.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-health-diagnostics-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.health-diagnostics.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.DOWNLOAD_PATH = path.join(tempDir, "downloads");
process.env.MUSIC_PATH = path.join(tempDir, "music");
process.env.SPATIAL_PATH = path.join(tempDir, "spatial");
process.env.VIDEO_PATH = path.join(tempDir, "video");
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";
process.env.DISCOGENIUS_SCHEDULER_THREAD_LIMIT = "1";

for (const directory of [
  process.env.DOWNLOAD_PATH,
  process.env.MUSIC_PATH,
  process.env.SPATIAL_PATH,
  process.env.VIDEO_PATH,
]) {
  fs.mkdirSync(directory, { recursive: true });
}

let dbModule: typeof import("../../database.js");
let healthModule: typeof import("./health.js");
let runtimeDiagnosticsModule: typeof import("./runtime-diagnostics.js");
let workerPoolModule: typeof import("./worker/command-worker-pool.js");
let bootstrapSnapshot: ReturnType<typeof import("./health.js").collectHealthDiagnosticsSnapshot>;

before(async () => {
  dbModule = await import("../../database.js");
  healthModule = await import("./health.js");
  runtimeDiagnosticsModule = await import("./runtime-diagnostics.js");
  workerPoolModule = await import("./worker/command-worker-pool.js");

  bootstrapSnapshot = healthModule.collectHealthDiagnosticsSnapshot();
  dbModule.initDatabase();
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM commands").run();
  dbModule.db.prepare("DELETE FROM runtime_controls").run();
  dbModule.db.prepare("DELETE FROM scheduled_tasks").run();
  dbModule.db.prepare("DELETE FROM ProviderAuthState").run();
  healthModule.clearHealthCapabilityCache();
});

after(async () => {
  await workerPoolModule.CommandWorkerPool.stop();
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("lightweight diagnostics tolerate collection before schema initialization", () => {
  assert.equal(bootstrapSnapshot.subsystems.database.schema.status, "warning");
  assert.equal(bootstrapSnapshot.subsystems.database.schema.details?.userVersion, 0);
  assert.equal(bootstrapSnapshot.subsystems.database.lastDeepResult, null);
  assert.ok(bootstrapSnapshot.subsystems.commandQueue);
  assert.ok(bootstrapSnapshot.subsystems.scheduledTasks);
  assert.equal(bootstrapSnapshot.subsystems.providerAuth.status, "ok");
  assert.deepEqual(bootstrapSnapshot.providerAuth, []);
  assert.equal(bootstrapSnapshot.issues.some((issue) => issue.scope === "providers.auth"), false);
});

test("a provider that needs re-login warns without making health unhealthy", async () => {
  const auth = await import("../providers/provider-auth-state.js");
  await auth.recordProviderAuthFailure("deezer", "Deezer ARL is invalid or expired.");
  const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
  assert.equal(snapshot.subsystems.providerAuth.status, "warning");
  assert.equal(snapshot.providerAuth[0]?.provider, "deezer");
  assert.equal(snapshot.providerAuth[0]?.status, "needs_reauth");
  assert.equal(snapshot.providerAuth[0]?.banner, "Reconnect Deezer");
  assert.notEqual(snapshot.status, "unhealthy");
  const issue = snapshot.issues.find((item) => item.scope === "providers.auth");
  assert.equal(issue?.status, "warning");
});

test("a YouTube bot check is named in one plain sentence, not in yt-dlp's words", async () => {
  const auth = await import("../providers/provider-auth-state.js");
  await auth.recordProviderAuthFailure("youtube-music",
    "yt-dlp exited with code 1: ERROR: [youtube] 7guO2-85uPI: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.");
  const issue = healthModule.collectHealthDiagnosticsSnapshot().issues.find((item) => item.scope === "providers.auth");
  assert.match(issue?.message ?? "", /YouTube wants to confirm you're not a bot/);
  assert.doesNotMatch(issue?.message ?? "", /yt-dlp|--cookies/);
});

test("lightweight diagnostics expose schema, WAL, storage, queue, and configured connectivity", () => {
  const snapshot = healthModule.collectHealthDiagnosticsSnapshot();

  assert.equal(snapshot.subsystems.database.schema.details?.userVersion, BASE_SCHEMA_VERSION);
  assert.equal(snapshot.subsystems.database.schema.details?.journalMode, "wal");
  assert.equal(snapshot.subsystems.database.wal.status, "ok");
  assert.equal(snapshot.subsystems.database.storage.status, "ok");
  assert.equal(snapshot.subsystems.commandQueue.status, "ok");
  assert.equal(snapshot.subsystems.scheduledTasks.status, "ok");
  assert.equal(snapshot.subsystems.imports.status, "ok");
  assert.equal(snapshot.subsystems.providerAuth.status, "ok");
  assert.deepEqual(snapshot.providerAuth, []);
  assert.equal(snapshot.subsystems.database.deep.status, "ok");
});

test("without TIDAL, a missing downloader is one problem and its sign-in is none", () => {
  const saved = { disabled: process.env.DISCOGENIUS_DISABLE_DOWNLOADS, binary: process.env.TIDDL_BIN };
  delete process.env.DISCOGENIUS_DISABLE_DOWNLOADS;
  process.env.TIDDL_BIN = "tiddl-is-not-installed";
  try {
    healthModule.clearHealthCapabilityCache();
    const messages = healthModule.collectHealthDiagnosticsSnapshot().issues.map((issue) => issue.message);
    assert.deepEqual(messages.filter((message) => message.includes("tiddl") && !message.includes("directory")), ["tiddl is not available on PATH"]);
  } finally {
    if (saved.disabled === undefined) delete process.env.DISCOGENIUS_DISABLE_DOWNLOADS;
    else process.env.DISCOGENIUS_DISABLE_DOWNLOADS = saved.disabled;
    if (saved.binary === undefined) delete process.env.TIDDL_BIN;
    else process.env.TIDDL_BIN = saved.binary;
    healthModule.clearHealthCapabilityCache();
  }
});

test("runtime diagnostics retain bounded API latency percentiles and exclude streams", () => {
  const before = runtimeDiagnosticsModule.getRuntimeDiagnosticsSnapshot();

  runtimeDiagnosticsModule.trackRuntimeRequest("GET", "/api/v1/artist?limit=1")(200);
  runtimeDiagnosticsModule.trackRuntimeRequest("GET", "/api/v1/stats")(200);
  runtimeDiagnosticsModule.trackRuntimeRequest("GET", "/api/v1/events")(200);
  runtimeDiagnosticsModule.trackRuntimeRequest("GET", "/assets/index.js")(200);

  const after = runtimeDiagnosticsModule.getRuntimeDiagnosticsSnapshot();
  assert.equal(after.totalRequests, before.totalRequests + 2);
  assert.equal(after.totalStreamingRequests, before.totalStreamingRequests + 1);
  assert.equal(after.requestLatency.sampleCount, before.requestLatency.sampleCount + 2);
  assert.ok(after.requestLatency.capacity >= after.requestLatency.sampleCount);
  assert.ok(after.requestLatency.p50Ms >= 0);
  assert.ok(after.requestLatency.p95Ms >= after.requestLatency.p50Ms);
  assert.ok(after.requestLatency.p99Ms >= after.requestLatency.p95Ms);
});

async function runBackup() {
  const { backupDatabase } = await import("../database/database-backup.js");
  return backupDatabase();
}

test("a backup records quick_check and foreign-key evidence", async () => {
  const { backupPath, integrity } = await runBackup();
  assert.equal(integrity.status, "healthy");
  assert.deepEqual(integrity.quickCheck.results, ["ok"]);
  assert.equal(integrity.foreignKeys.violationCount, 0);
  assert.equal(integrity.persisted, true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(backupPath)).filter((name) => name.startsWith(path.basename(backupPath))),
    [path.basename(backupPath)],
    "the backup is one file",
  );

  const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
  assert.equal(snapshot.subsystems.database.deep.status, "ok");
  assert.equal(snapshot.subsystems.database.lastDeepResult?.checkedAt, integrity.checkedAt);
});

test("a backup with foreign-key violations is unhealthy and keeps every older backup", async () => {
  const backupsDir = path.join(tempDir, "Backups");
  const older = Array.from({ length: 8 }, (_, index) => `discogenius_backup_2026-01-0${index + 1}T00-00-00-000Z.db`);
  for (const name of older) fs.writeFileSync(path.join(backupsDir, name), "older backup");
  dbModule.db.pragma("foreign_keys = OFF");
  dbModule.db.exec(`
    CREATE TABLE health_diagnostic_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE health_diagnostic_child (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER NOT NULL REFERENCES health_diagnostic_parent(id)
    );
    INSERT INTO health_diagnostic_child (id, parent_id) VALUES (1, 999);
  `);

  try {
    const { integrity, prunedCount } = await runBackup();
    assert.equal(integrity.status, "unhealthy");
    assert.equal(integrity.quickCheck.status, "ok");
    assert.equal(integrity.foreignKeys.violationCount, 1);
    assert.equal(integrity.foreignKeys.sample[0].table, "health_diagnostic_child");
    assert.equal(prunedCount, 0);
    assert.ok(older.every((name) => fs.existsSync(path.join(backupsDir, name))));

    const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
    assert.equal(snapshot.subsystems.database.deep.status, "error");
    assert.ok(snapshot.issues.some((issue) => issue.scope === "database.deep"));
  } finally {
    dbModule.db.exec(`
      DROP TABLE health_diagnostic_child;
      DROP TABLE health_diagnostic_parent;
    `);
    dbModule.db.pragma("foreign_keys = ON");
  }

  const { backupPath } = await runBackup();
  const kept = fs.readdirSync(backupsDir).filter((name) => name.endsWith(".db"));
  assert.equal(kept.length, 3);
  assert.ok(kept.includes(path.basename(backupPath)));
  assert.ok(!kept.includes(older[0]));
});

test("damaged FTS blobs found in the backup are rebuilt from canonical data", async () => {
  dbModule.db.prepare("INSERT INTO ArtistMetadata(mbid, name) VALUES('fts-repair-test', 'Bastille')").run();
  dbModule.db.unsafeMode(true);
  try { dbModule.db.exec("UPDATE CatalogSearch_data SET block = x'00' WHERE id > 10"); }
  finally { dbModule.db.unsafeMode(false); }
  const { integrity } = await runBackup();
  assert.equal(integrity.status, "healthy");
  assert.deepEqual(integrity.quickCheck.results, ["rebuilt CatalogSearch", "ok"]);
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS n FROM CatalogSearch WHERE CatalogSearch MATCH 'Bastille'").get() as { n: number }).n, 1);
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS n FROM ArtistMetadata WHERE mbid = 'fts-repair-test'").get() as { n: number }).n, 1);
});

test("damage that stops the check itself is recorded as unhealthy", async () => {
  dbModule.db.exec("CREATE TABLE damaged_probe (id INTEGER PRIMARY KEY, value TEXT)");
  dbModule.db.unsafeMode(true);
  try {
    dbModule.db.pragma("writable_schema = ON");
    dbModule.db.exec("UPDATE sqlite_master SET sql = 'CREATE TABLE damaged_probe (' WHERE name = 'damaged_probe'");
    const { integrity } = await runBackup();
    assert.equal(integrity.status, "unhealthy");
    assert.equal(integrity.quickCheck.status, "error");
    assert.match(integrity.quickCheck.results.join(" "), /malformed/);
    assert.equal(healthModule.collectHealthDiagnosticsSnapshot().subsystems.database.deep.status, "error");
  } finally {
    dbModule.db.exec("UPDATE sqlite_master SET sql = 'CREATE TABLE damaged_probe (id INTEGER PRIMARY KEY, value TEXT)' WHERE name = 'damaged_probe'");
    dbModule.db.pragma("writable_schema = OFF");
    dbModule.db.unsafeMode(false);
    dbModule.db.exec("DROP TABLE damaged_probe");
  }
});

test("a backup finishes while other connections keep writing", async () => {
  dbModule.db.exec("CREATE TABLE backup_probe (id INTEGER PRIMARY KEY, value BLOB)");
  dbModule.db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8000) INSERT INTO backup_probe SELECT i, randomblob(4000) FROM n");
  const write = dbModule.db.prepare("UPDATE backup_probe SET value = randomblob(4000) WHERE id = 1");
  const writer = setInterval(() => write.run(), 1);
  try {
    const { integrity } = await runBackup();
    assert.equal(integrity.status, "healthy");
  } finally {
    clearInterval(writer);
    dbModule.db.exec("DROP TABLE backup_probe");
  }
});

test("bounded diagnostics flag aging work, failed imports, and overdue tasks", async () => {
  const { setBackgroundWorkPaused } = await import("./runtime-control.js");
  dbModule.db.prepare(`
    INSERT INTO commands (
      name, payload, status, priority, created_at, completed_at, updated_at
    ) VALUES
      ('CheckHealth', '{}', 'queued', 0, datetime('now', '-5 hours'), NULL, CURRENT_TIMESTAMP),
      (
        'ImportDownload',
        '{"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-1 hour'),
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
  `).run();
  dbModule.db.prepare(`
    INSERT INTO scheduled_tasks (
      task_key, name, interval_minutes, enabled, last_queued_at, updated_at
    ) VALUES (
      'health-check',
      'Check Health',
      30,
      1,
      datetime('now', '-5 hours'),
      CURRENT_TIMESTAMP
    )
  `).run();

  process.env.DISCOGENIUS_QUEUE_AGE_WARNING_MS = "1000";
  process.env.DISCOGENIUS_QUEUE_AGE_ERROR_MS = "2000";
  try {
    const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
    assert.equal(snapshot.subsystems.commandQueue.status, "warning");
    assert.match(snapshot.subsystems.commandQueue.message, /the oldest has waited \d+ minutes/);
    assert.equal(snapshot.subsystems.imports.status, "ok");
    assert.equal(snapshot.subsystems.imports.details?.failedLast7Days, 1);
    assert.match(snapshot.subsystems.imports.message, /1 failed in the last 7 days/);
    assert.equal(snapshot.subsystems.scheduledTasks.status, "warning");

    setBackgroundWorkPaused(true);
    const paused = healthModule.collectHealthDiagnosticsSnapshot();
    assert.equal(paused.subsystems.commandQueue.status, "ok", "a pause the user chose is no fault");
    assert.match(paused.subsystems.commandQueue.message, /^Tasks are paused: 1 waiting/);
    assert.equal(paused.subsystems.scheduledTasks.status, "ok");
  } finally {
    setBackgroundWorkPaused(false);
    delete process.env.DISCOGENIUS_QUEUE_AGE_WARNING_MS;
    delete process.env.DISCOGENIUS_QUEUE_AGE_ERROR_MS;
  }
});

test("superseded past failures do not count and past failures alone do not degrade health (#171)", () => {
  // Record a passing deep check so only command/import health determines overall status.
  healthModule.recordDatabaseIntegrity({ quickCheck: ["ok"], foreignKeyViolationCount: 0, foreignKeySample: [] }, 1);

  dbModule.db.prepare(`
    INSERT INTO commands (
      name, ref_id, payload, status, priority, created_at, completed_at, updated_at
    ) VALUES
      (
        'DownloadAlbum',
        'rg-resolved:stereo',
        '{"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours')
      ),
      (
        'DownloadAlbum',
        'rg-resolved:stereo',
        '{"downloadState":{"state":"completed"}}',
        'completed',
        0,
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour')
      ),
      (
        'DownloadAlbum',
        'rg-still-failed:stereo',
        '{"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-30 minutes'),
        datetime('now', '-30 minutes'),
        datetime('now', '-30 minutes')
      )
  `).run();

  const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
  assert.match(snapshot.version, /^\d+\.\d+\.\d+/);
  assert.equal(snapshot.subsystems.commandQueue.status, "ok");
  assert.equal(snapshot.subsystems.commandQueue.details?.failedLast24h, 1);
  assert.equal(snapshot.subsystems.imports.status, "ok");
  assert.equal(snapshot.subsystems.imports.details?.failedLast7Days, 1);
  assert.equal(snapshot.status, "healthy");

  // Once the remaining item also succeeds, unresolved failure counts drop to 0.
  dbModule.db.prepare(`
    INSERT INTO commands (
      name, ref_id, payload, status, priority, created_at, completed_at, updated_at
    ) VALUES (
      'DownloadAlbum',
      'rg-still-failed:stereo',
      '{"downloadState":{"state":"completed"}}',
      'completed',
      0,
      datetime('now', '-5 minutes'),
      datetime('now', '-5 minutes'),
      datetime('now', '-5 minutes')
    )
  `).run();

  const resolvedSnapshot = healthModule.collectHealthDiagnosticsSnapshot();
  assert.equal(resolvedSnapshot.subsystems.commandQueue.details?.failedLast24h, 0);
  assert.equal(resolvedSnapshot.subsystems.imports.details?.failedLast7Days, 0);
  assert.equal(resolvedSnapshot.subsystems.imports.details?.latestFailureAt, null);
});

test("DownloadAlbum superseding matches across mismatched releaseGroupMbid and albumId payload keys (#184)", () => {
  healthModule.recordDatabaseIntegrity({ quickCheck: ["ok"], foreignKeyViolationCount: 0, foreignKeySample: [] }, 1);

  dbModule.db.prepare(`
    INSERT INTO commands (
      name, ref_id, payload, status, priority, created_at, completed_at, updated_at
    ) VALUES
      -- Failure has only albumId; later completion has both releaseGroupMbid and albumId
      (
        'DownloadAlbum',
        'plan:1',
        '{"albumId":"42","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours')
      ),
      (
        'DownloadAlbum',
        'plan:2',
        '{"releaseGroupMbid":"rg-1","albumId":"42","libraryId":1,"downloadState":{"state":"completed"}}',
        'completed',
        0,
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour')
      ),
      -- Failure has both releaseGroupMbid and albumId; later completion has only albumId
      (
        'DownloadAlbum',
        'plan:3',
        '{"releaseGroupMbid":"rg-2","albumId":"99","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours')
      ),
      (
        'DownloadAlbum',
        'plan:4',
        '{"albumId":"99","libraryId":1,"downloadState":{"state":"completed"}}',
        'completed',
        0,
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour')
      ),
      -- Failure stores MBID in albumId; later completion stores it in releaseGroupMbid
      (
        'DownloadAlbum',
        'plan:5',
        '{"albumId":"rg-3","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours')
      ),
      (
        'DownloadAlbum',
        'plan:6',
        '{"releaseGroupMbid":"rg-3","libraryId":1,"downloadState":{"state":"completed"}}',
        'completed',
        0,
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour')
      ),
      -- Numeric albumId vs string albumId
      (
        'DownloadAlbum',
        'plan:7',
        '{"albumId":77,"libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours')
      ),
      (
        'DownloadAlbum',
        'plan:8',
        '{"releaseGroupMbid":"rg-4","albumId":"77","libraryId":1,"downloadState":{"state":"completed"}}',
        'completed',
        0,
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour'),
        datetime('now', '-1 hour')
      ),
      -- Different libraryId must NOT supersede
      (
        'DownloadAlbum',
        'plan:9',
        '{"albumId":"42","libraryId":2,"downloadState":{"state":"importFailed"}}',
        'failed',
        0,
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours'),
        datetime('now', '-2 hours')
      )
  `).run();

  const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
  assert.equal(snapshot.subsystems.commandQueue.details?.failedLast24h, 1);
  assert.equal(snapshot.subsystems.imports.details?.failedLast7Days, 1);
});

test("health stays fast with many large completed DownloadAlbum payloads and recent failures", () => {
  const filler = "x".repeat(20_000);
  const insert = dbModule.db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, priority, created_at, completed_at, updated_at)
    VALUES ('DownloadAlbum', ?, ?, ?, 0, datetime('now', '-3 hours'), datetime('now', ?), datetime('now', ?))
  `);
  dbModule.db.transaction(() => {
    for (let i = 0; i < 120; i++) {
      const payload = JSON.stringify({ albumId: `fail-${i}`, libraryId: 1, downloadState: { state: "importFailed" } });
      insert.run(`fail:${i}`, payload, "failed", "-2 hours", "-2 hours");
    }
  })();
  for (let start = 0; start < 1200; start += 200) {
    const end = Math.min(1200, start + 200);
    dbModule.db.transaction(() => {
      for (let i = start; i < end; i++) {
        const payload = JSON.stringify({ albumId: `done-${i}`, libraryId: 1, padding: filler });
        insert.run(`done:${i}`, payload, "completed", "-1 hour", "-1 hour");
      }
    })();
  }

  const started = performance.now();
  const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
  const elapsedMs = performance.now() - started;

  assert.equal(snapshot.subsystems.commandQueue.details?.failedLast24h, 120);
  assert.equal(snapshot.subsystems.imports.details?.failedLast7Days, 120);
  // 120 failures x 1200 completions, each pair re-parsing 20 KB payloads, took ~3 s before; the fix parses each payload once.
  assert.ok(elapsedMs < 1_500, `health collection took ${Math.round(elapsedMs)} ms`);
});

test("import health measures import progress rather than download start or pending time", () => {
  dbModule.db.prepare(`
    INSERT INTO commands (name, payload, status, priority, started_at, last_progress_at, updated_at)
    VALUES
      ('DownloadAlbum', '{"downloadState":{"state":"importing"}}', 'started', 0,
       datetime('now', '-3 hours'), datetime('now', '-5 minutes'), CURRENT_TIMESTAMP),
      ('DownloadAlbum', '{"downloadState":{"state":"importPending"}}', 'started', 0,
       datetime('now', '-3 hours'), datetime('now', '-3 hours'), CURRENT_TIMESTAMP)
  `).run();
  assert.equal(healthModule.collectHealthDiagnosticsSnapshot().subsystems.imports.status, "ok");

  dbModule.db.prepare(`
    UPDATE commands SET last_progress_at = datetime('now', '-3 hours')
    WHERE json_extract(payload, '$.downloadState.state') = 'importing'
  `).run();
  const importCheck = healthModule.collectHealthDiagnosticsSnapshot().subsystems.imports;
  assert.equal(importCheck.status, "error");
  assert.equal((importCheck.details?.stale as unknown[]).length, 1);
});

test("polled health reuses one snapshot for ten seconds, then collects a fresh one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = await healthModule.getRecentHealthDiagnosticsSnapshot();
  t.mock.timers.setTime(Date.now() + 9_999);
  assert.equal(await healthModule.getRecentHealthDiagnosticsSnapshot(), first);
  t.mock.timers.setTime(Date.now() + 1);
  const refreshed = await healthModule.getRecentHealthDiagnosticsSnapshot();
  assert.notEqual(refreshed, first);
  assert.ok(Date.parse(refreshed.checkedAt) > Date.parse(first.checkedAt));
});

test("the warning about tracks that preview but do not download names them", () => {
  const item = dbModule.db.prepare("INSERT INTO ProviderItems (provider, entity_type, provider_id, title) VALUES ('deezer', 'track', ?, ?)");
  const bug = dbModule.db.prepare("INSERT INTO config (key, value, description, updated_at) VALUES (?, ?, 'bug', ?)");
  try {
    for (const [index, title] of ["Roundabout", "Cans and Brahms", "Mood for a Day", "Heart of the Sunrise"].entries()) {
      item.run(`bug-${index}`, title);
      bug.run(
        `download.offer_bug.deezer.track.bug-${index}`,
        JSON.stringify({ provider: "deezer", entityType: "track", providerId: `bug-${index}` }),
        `2026-12-30 12:0${index}:00`,
      );
    }
    const issue = healthModule.collectHealthDiagnosticsSnapshot().issues.find((entry) => entry.scope === "downloads.offerBugs");
    assert.equal(
      issue?.message,
      '4 tracks play as a preview, but the download keeps failing: "Heart of the Sunrise", "Mood for a Day", "Cans and Brahms" and 1 more',
    );
  } finally {
    dbModule.db.prepare("DELETE FROM config WHERE key LIKE 'download.offer_bug.%'").run();
    dbModule.db.prepare("DELETE FROM ProviderItems WHERE provider_id LIKE 'bug-%'").run();
  }
});

test("damaged TrackFiles emit one files.damaged warning without making health unhealthy", async () => {
  const { getConfigSection, updateConfig } = await import("../config/config.js");
  healthModule.recordDatabaseIntegrity({ quickCheck: ["ok"], foreignKeyViolationCount: 0, foreignKeySample: [] }, 1);
  const prevUpgrade = getConfigSection("quality").upgrade_existing_files;
  const insert = dbModule.db.prepare(`
    INSERT INTO TrackFiles (
      library_slot, file_path, relative_path, library_root, filename, extension, file_type, damage_reason
    ) VALUES ('stereo', ?, ?, '/music', ?, 'flac', 'track', ?)
  `);
  try {
    assert.equal(healthModule.collectHealthDiagnosticsSnapshot().issues.some((item) => item.scope === "files.damaged"), false);

    updateConfig("quality", { upgrade_existing_files: false });
    insert.run("/music/damaged-1.flac", "damaged-1.flac", "damaged-1.flac", "ffmpeg alac decode failed");
    const single = healthModule.collectHealthDiagnosticsSnapshot();
    const singleIssue = single.issues.filter((item) => item.scope === "files.damaged");
    assert.equal(singleIssue.length, 1);
    assert.equal(singleIssue[0].status, "warning");
    assert.equal(singleIssue[0].details?.count, 1);
    assert.match(singleIssue[0].message, /One library file is damaged.*Turn on Upgrade existing files/i);
    assert.notEqual(single.status, "unhealthy");

    updateConfig("quality", { upgrade_existing_files: true });
    insert.run("/music/damaged-2.flac", "damaged-2.flac", "damaged-2.flac", "invalid audio frame");
    const plural = healthModule.collectHealthDiagnosticsSnapshot();
    const pluralIssue = plural.issues.filter((item) => item.scope === "files.damaged");
    assert.equal(pluralIssue.length, 1);
    assert.equal(pluralIssue[0].status, "warning");
    assert.equal(pluralIssue[0].details?.count, 2);
    assert.match(pluralIssue[0].message, /2 library files are damaged.*Check upgrades will replace them/i);
  } finally {
    updateConfig("quality", { upgrade_existing_files: prevUpgrade });
    dbModule.db.prepare("DELETE FROM TrackFiles WHERE file_path IN ('/music/damaged-1.flac', '/music/damaged-2.flac')").run();
  }
});

test("single 7-day superseded-album pass keeps exact 24h and 7d failure parity without querying twice", async () => {
  const Database = (await import("better-sqlite3")).default;
  healthModule.recordDatabaseIntegrity({ quickCheck: ["ok"], foreignKeyViolationCount: 0, foreignKeySample: [] }, 1);

  dbModule.db.prepare(`
    INSERT INTO commands (
      name, ref_id, payload, status, priority, created_at, completed_at, updated_at
    ) VALUES
      -- Failed 3 days ago, superseded 2 days ago: excluded from both 7d and 24h
      (
        'DownloadAlbum', 'p:old-fail',
        '{"releaseGroupMbid":"rg-old","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed', 0, datetime('now', '-3 days'), datetime('now', '-3 days'), datetime('now', '-3 days')
      ),
      (
        'DownloadAlbum', 'p:old-done',
        '{"releaseGroupMbid":"rg-old","libraryId":1,"downloadState":{"state":"completed"}}',
        'completed', 0, datetime('now', '-2 days'), datetime('now', '-2 days'), datetime('now', '-2 days')
      ),
      -- Failed 3 days ago, NOT superseded: counted in 7d only (not 24h)
      (
        'DownloadAlbum', 'p:old-open',
        '{"releaseGroupMbid":"rg-old-open","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed', 0, datetime('now', '-3 days'), datetime('now', '-3 days'), datetime('now', '-3 days')
      ),
      -- Failed 2 hours ago, superseded 1 hour ago: excluded from both 24h and 7d
      (
        'DownloadAlbum', 'p:recent-fail',
        '{"albumId":"42","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed', 0, datetime('now', '-2 hours'), datetime('now', '-2 hours'), datetime('now', '-2 hours')
      ),
      (
        'DownloadAlbum', 'p:recent-done',
        '{"releaseGroupMbid":"rg-recent","albumId":"42","libraryId":1,"downloadState":{"state":"completed"}}',
        'completed', 0, datetime('now', '-1 hour'), datetime('now', '-1 hour'), datetime('now', '-1 hour')
      ),
      -- Failed 30 minutes ago, NOT superseded: counted in both 24h and 7d
      (
        'DownloadAlbum', 'p:recent-open',
        '{"releaseGroupMbid":"rg-recent-open","libraryId":1,"downloadState":{"state":"importFailed"}}',
        'failed', 0, datetime('now', '-30 minutes'), datetime('now', '-30 minutes'), datetime('now', '-30 minutes')
      ),
      -- Malformed JSON must not throw on insert or health collection
      (
        'DownloadAlbum', 'p:malformed',
        '{broken-json',
        'failed', 0, datetime('now', '-15 minutes'), datetime('now', '-15 minutes'), datetime('now', '-15 minutes')
      )
  `).run();

  let outcomeQueries = 0;
  const origPrepare = Database.prototype.prepare;
  Database.prototype.prepare = function (this: InstanceType<typeof Database>, source: string) {
    if (/INDEXED BY idx_commands_album_outcome\b/.test(source)) outcomeQueries += 1;
    return origPrepare.call(this, source);
  } as typeof origPrepare;

  try {
    const snapshot = healthModule.collectHealthDiagnosticsSnapshot();
    assert.equal(snapshot.subsystems.commandQueue.details?.failedLast24h, 1);
    assert.equal(snapshot.subsystems.imports.details?.failedLast7Days, 2);
    assert.equal(outcomeQueries, 2, `expected one 7d superseded pass (2 queries), got ${outcomeQueries}`);
  } finally {
    Database.prototype.prepare = origPrepare;
  }
});
