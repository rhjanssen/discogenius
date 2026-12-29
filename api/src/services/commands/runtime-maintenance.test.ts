import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-maintenance-admission-"));
process.env.DB_PATH = path.join(root, "active.db");
process.env.DISCOGENIUS_CONFIG_DIR = root;
let database: typeof import("../../database.js");
let maintenance: typeof import("./runtime-maintenance.js");
before(async () => {
  database = await import("../../database.js");
  database.initDatabase();
  maintenance = await import("./runtime-maintenance.js");
});
after(() => {
  database.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

test("housekeeping waits for the writer before pruning stale tracked assets", async () => {
  database.db.prepare("INSERT INTO ArtistMetadata(id, mbid, name) VALUES (1, 'maintenance-artist', 'Test Artist')").run();
  database.db.prepare("INSERT INTO MetadataFiles(artist_id, file_path, relative_path, library_root, extension, type, file_type) VALUES ('maintenance-artist', ?, 'missing-cover.jpg', ?, 'jpg', 'AlbumImage', 'cover')")
    .run(path.join(root, "missing-cover.jpg"), root);
  let admit!: () => void;
  let release!: () => void;
  const admitted = new Promise<void>(resolve => { admit = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const writer = database.withSqliteWriteGateAsyncForTests(async () => { admit(); await blocked; }, "test:held-writer");
  await admitted;
  let settled = false;
  const run = maintenance.runRuntimeMaintenance().then(result => { settled = true; return result; });
  try {
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(settled, false);
    assert.equal((database.db.prepare("SELECT COUNT(*) AS count FROM MetadataFiles").get() as { count: number }).count, 1);
  } finally { release(); }
  await writer;
  const result = await run;
  assert.equal(result.staleTrackedAssetsRemoved, 1);
  assert.equal((database.db.prepare("SELECT COUNT(*) AS count FROM MetadataFiles").get() as { count: number }).count, 0);
});

test("sidecar disk checks release writer admission and cannot delete a concurrently repaired path", async t => {
  const { LibraryFilesService } = await import("../mediafiles/library-files.js");
  const stale = path.join(root, "race-cover.jpg");
  const repaired = path.join(root, "repaired-cover.jpg");
  fs.writeFileSync(repaired, "cover");
  const id = Number(database.db.prepare(`INSERT INTO MetadataFiles
    (artist_id, file_path, relative_path, library_root, extension, type, file_type)
    VALUES ('maintenance-artist', ?, 'race-cover.jpg', ?, 'jpg', 'AlbumImage', 'cover')`).run(stale, root).lastInsertRowid);
  const stat = fs.promises.stat;
  let checking!: () => void;
  let release!: () => void;
  const checked = new Promise<void>(resolve => { checking = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(fs.promises, "stat", async (file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === stale) { checking(); await blocked; }
    return stat(file, ...args as []);
  });
  const pruning = LibraryFilesService.pruneStaleTrackedAssets();
  await checked;
  try {
    await database.withSqliteWriteGate(() => database.db.prepare(`UPDATE MetadataFiles
      SET file_path = ?, relative_path = 'repaired-cover.jpg' WHERE id = ?`).run(repaired, id), "test:repair-during-stat");
  } finally { release(); }
  assert.equal((await pruning).removed, 0);
  assert.equal((database.db.prepare("SELECT file_path FROM MetadataFiles WHERE id = ?").get(id) as { file_path: string }).file_path, repaired);
});

test("repeated housekeeping preserves distinct physical audio row identities and linked lyrics", async () => {
  const ids = ["one", "two"].map(name => {
    const file = path.join(root, `${name}.flac`);
    fs.writeFileSync(file, "fixture");
    return Number(database.db.prepare(`INSERT INTO TrackFiles
      (file_path, filename, relative_path, library_root, extension, file_type, library_slot, canonical_track_mbid, canonical_recording_mbid)
      VALUES (?, ?, ?, ?, 'flac', 'track', 'stereo', 'same-track', 'same-recording')`).run(file, `${name}.flac`, `${name}.flac`, root).lastInsertRowid);
  });
  const lyric = path.join(root, "one.lrc");
  fs.writeFileSync(lyric, "[00:01]Fixture");
  database.db.prepare(`INSERT INTO LyricFiles (artist_id, track_file_id, file_path, relative_path, library_root, extension)
    VALUES ('maintenance-artist', ?, ?, 'one.lrc', ?, 'lrc')`).run(ids[0], lyric, root);
  await maintenance.runRuntimeMaintenance();
  await maintenance.runRuntimeMaintenance();
  assert.deepEqual((database.db.prepare("SELECT id FROM TrackFiles WHERE canonical_track_mbid = 'same-track' ORDER BY id").all() as Array<{ id: number }>).map(row => row.id), ids);
  assert.equal((database.db.prepare("SELECT track_file_id FROM LyricFiles WHERE file_path = ?").get(lyric) as { track_file_id: number }).track_file_id, ids[0]);
});

test("an import is admitted while a long Housekeeping run is active", async () => {
  const { CommandManager } = await import("./command.js");
  const { CommandQueueManager } = await import("./command-queue-manager.js");
  const { CommandNames } = await import("./command-names.js");

  // Housekeeping is running (started)
  const housekeepingId = CommandQueueManager.push(CommandNames.Housekeeping, {});
  CommandQueueManager.claimForExecution(housekeepingId, "housekeeping-worker", 60_000);

  // 1. canStartCommand for ImportDownload must be true
  const importCheck = CommandManager.canStartCommand(CommandNames.ImportDownload);
  assert.equal(importCheck.canStart, true, "ImportDownload must be able to start while Housekeeping is active");

  // 2. Completed download claiming import execution must succeed while Housekeeping is active
  const downloadId = CommandQueueManager.push(CommandNames.DownloadAlbum, { provider: "tidal", providerId: "album" } as any);
  CommandQueueManager.claimForExecution(downloadId, "download-worker", 60_000);
  const admitted = CommandQueueManager.claimImportForExecution(downloadId, "download-worker");
  assert.equal(admitted, true, "Completed download must be admitted for import while Housekeeping is active");

  CommandQueueManager.complete(downloadId, "download-worker");
  CommandQueueManager.complete(housekeepingId, "housekeeping-worker");
});

test("cancel stops Housekeeping within one batch and marks command cancelled", async () => {
  const { CommandQueueManager } = await import("./command-queue-manager.js");
  const { CommandNames } = await import("./command-names.js");
  const { handleHousekeeping } = await import("./handlers/maintenance-handlers.js");
  const { persistCommandOutcome } = await import("./command-context.js");
  const { cancelNonDownloadCommand } = await import("./command-control-service.js");

  const id = CommandQueueManager.push(CommandNames.Housekeeping, {});
  const job = CommandQueueManager.claimForExecution(id, "cancel-test-worker", 60_000)!;

  const ctx = {
    updateCommandDescription: () => {},
    formatArtistPhaseDescription: () => "",
    formatWorkflowCommandLabel: () => "",
    resolveArtistLabel: () => "",
    yieldToEventLoop: async () => {},
  };

  // Request cancellation via cancelNonDownloadCommand (simulating DELETE /api/v1/command/:id)
  await cancelNonDownloadCommand(id);
  assert.equal(CommandQueueManager.get(id)?.payload.cancelRequested, true);

  // Run handleHousekeeping - should throw cancellation error
  let errorCaught: unknown;
  try {
    await handleHousekeeping(job as any, ctx);
  } catch (err) {
    errorCaught = err;
  }
  assert.match((errorCaught as Error)?.message || "", /Housekeeping cancellation requested/);

  // persistCommandOutcome records the cancelled status
  const outcome = await persistCommandOutcome(job, errorCaught);
  assert.equal(outcome, "cancelled");
  assert.equal(CommandQueueManager.get(id)?.status, "cancelled");
});

test("hard timeout stops Housekeeping cleanly without error and completes without retry", async () => {
  const { CommandQueueManager } = await import("./command-queue-manager.js");
  const { CommandNames } = await import("./command-names.js");
  const { handleHousekeeping } = await import("./handlers/maintenance-handlers.js");
  const { persistCommandOutcome } = await import("./command-context.js");

  // Direct runRuntimeMaintenance timeout test
  const summary = await maintenance.runRuntimeMaintenance({
    timeoutMs: -1, // immediate timeout
  });
  assert.equal(summary.timedOut, true);

  // Through command handler
  const id = CommandQueueManager.push(CommandNames.Housekeeping, {});
  const job = CommandQueueManager.claimForExecution(id, "timeout-test-worker", 60_000)!;

  let finalDescription = "";
  let finalProgress = 0;
  const ctx = {
    updateCommandDescription: (_job: any, options: { progress?: number; description?: string }) => {
      if (options.progress !== undefined) finalProgress = options.progress;
      if (options.description) finalDescription = options.description;
    },
    formatArtistPhaseDescription: () => "",
    formatWorkflowCommandLabel: () => "",
    resolveArtistLabel: () => "",
    yieldToEventLoop: async () => {},
  };

  process.env.DISCOGENIUS_HOUSEKEEPING_TIMEOUT_MS = "1";
  try {
    // Should NOT throw an error on timeout
    await handleHousekeeping(job as any, ctx);
  } finally {
    delete process.env.DISCOGENIUS_HOUSEKEEPING_TIMEOUT_MS;
  }

  assert.equal(finalProgress, 100);
  assert.match(finalDescription, /stopped at time limit/);

  // Outcome must be completed, not failed, so it does not retry 3x in a row
  const outcome = await persistCommandOutcome(job, null);
  assert.equal(outcome, "completed");
  assert.equal(CommandQueueManager.get(id)?.status, "completed");
});

test("task-schedule PATCH goes through SQLite write gate without database is locked", async () => {
  const { updateSystemTaskSchedule } = await import("./system-task-service.js");
  // Concurrently hold a write gate to verify that updateSystemTaskSchedule waits and succeeds
  let admit!: () => void;
  let release!: () => void;
  const admitted = new Promise<void>(resolve => { admit = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const writer = database.withSqliteWriteGateAsyncForTests(async () => {
    admit();
    await blocked;
  }, "test:held-writer-for-patch");

  await admitted;
  let patchSettled = false;
  const patchPromise = database.withSqliteWriteGate(
    () => updateSystemTaskSchedule("housekeeping", { enabled: false }),
    "system-task:update-schedule",
  ).then(res => { patchSettled = true; return res; });

  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(patchSettled, false, "PATCH must wait for the held write gate");
  release();
  await writer;

  const result = await patchPromise;
  assert.equal(result.enabled, false);
});

test("handleHousekeeping reports monotonic progress and stops promptly when cancelled during pre-maintenance", async () => {
  const { CommandQueueManager } = await import("./command-queue-manager.js");
  const { CommandNames } = await import("./command-names.js");
  const { handleHousekeeping } = await import("./handlers/maintenance-handlers.js");
  const { persistCommandOutcome } = await import("./command-context.js");

  const progressUpdates: Array<{ progress?: number; description?: string }> = [];
  const fullId = CommandQueueManager.push(CommandNames.Housekeeping, {});
  const fullJob = CommandQueueManager.claimForExecution(fullId, "progress-worker", 60_000)!;
  let yields = 0;
  await handleHousekeeping(fullJob as any, {
    updateCommandDescription: (_job: any, options: { progress?: number; description?: string }) => {
      progressUpdates.push(options);
    },
    formatArtistPhaseDescription: () => "",
    formatWorkflowCommandLabel: () => "",
    resolveArtistLabel: () => "",
    yieldToEventLoop: async () => { yields += 1; },
  });
  assert.ok(yields >= 8, `expected cooperative yields across phases, got ${yields}`);
  const numericProgress = progressUpdates.map((entry) => entry.progress).filter((p): p is number => typeof p === "number");
  assert.ok(numericProgress.length >= 10, `expected durable progress updates across phases, got ${numericProgress.length}`);
  assert.equal(numericProgress[0], 2);
  assert.equal(numericProgress.at(-1), 100);
  for (let i = 1; i < numericProgress.length; i++) {
    assert.ok(numericProgress[i] >= numericProgress[i - 1], `progress regressed: ${numericProgress[i - 1]} -> ${numericProgress[i]}`);
  }
  assert.ok(progressUpdates.some((entry) => entry.description?.includes("video cover folders")));
  CommandQueueManager.complete(fullId, "progress-worker");

  const cancelId = CommandQueueManager.push(CommandNames.Housekeeping, {});
  const cancelJob = CommandQueueManager.claimForExecution(cancelId, "cancel-mid-pre-worker", 60_000)!;
  const cancelUpdates: Array<{ progress?: number; description?: string }> = [];
  let cancelErr: unknown;
  try {
    await handleHousekeeping(cancelJob as any, {
      updateCommandDescription: (_job: any, options: { progress?: number; description?: string }) => {
        cancelUpdates.push(options);
        if (options.progress === 4) {
          CommandQueueManager.updateState(cancelId, {
            workerId: cancelJob.worker_id ?? undefined,
            payloadPatch: { cancelRequested: true },
          });
        }
      },
      formatArtistPhaseDescription: () => "",
      formatWorkflowCommandLabel: () => "",
      resolveArtistLabel: () => "",
      yieldToEventLoop: async () => {},
    });
  } catch (err) {
    cancelErr = err;
  }
  assert.match((cancelErr as Error)?.message || "", /Housekeeping cancellation requested/);
  assert.equal(cancelUpdates.some((entry) => (entry.progress ?? 0) >= 6), false, "cancelled pre-maintenance must not enter later phases");
  assert.equal(await persistCommandOutcome(cancelJob, cancelErr), "cancelled");
  assert.equal(CommandQueueManager.get(cancelId)?.status, "cancelled");
});

test("runRuntimeMaintenance cancels promptly during video cover relocation and leaves pending intent intact", async () => {
  const { VIDEO_MEDIA_COVER_RELOCATE_PREFIX } = await import("../catalog/catalog-recording-reconciliation.js");
  const key = `${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9101`;
  database.db.prepare("INSERT OR REPLACE INTO Recordings(id, mbid, title, is_video) VALUES (9102, 'vid-cancel-target', 'Target', 1)").run();
  database.db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES (?, '9102')").run(key);
  const oldDir = path.join(root, "media-cover", "Videos", "9101");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "cover-250.jpg"), "proxy-bytes");
  let cancelled = false;
  let err: unknown;
  try {
    await maintenance.runRuntimeMaintenance({
      isCancelled: () => cancelled,
      onProgress: (progress) => {
        if (progress === 45) cancelled = true;
      },
    });
  } catch (caught) {
    err = caught;
  }
  try {
    assert.match((err as Error)?.message || "", /Housekeeping cancellation requested/);
    assert.equal(fs.existsSync(oldDir), true);
    assert.equal(database.db.prepare("SELECT value FROM config WHERE key = ?").pluck().get(key), "9102");
  } finally {
    database.db.prepare("DELETE FROM config WHERE key = ?").run(key);
    database.db.prepare("DELETE FROM Recordings WHERE id = 9102").run();
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
});

test("housekeeping relocates merged video MediaCover folders safely across restarts", async (t) => {
  const { VIDEO_MEDIA_COVER_RELOCATE_PREFIX } = await import("../catalog/catalog-recording-reconciliation.js");
  const { reconcilePendingVideoMediaCoverFolders } = await import("../metadata/media-cover-cache-retirement.js");
  const videosRoot = path.join(root, "media-cover", "Videos");
  fs.mkdirSync(videosRoot, { recursive: true });

  const insertRec = database.db.prepare("INSERT OR REPLACE INTO Recordings(id, mbid, title, is_video) VALUES (?, ?, ?, 1)");
  const insertPending = database.db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES (?, ?)");
  const getPending = (fromId: string) =>
    database.db.prepare("SELECT value FROM config WHERE key = ?").pluck().get(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}${fromId}`);

  // 1. Absent destination: moves folder, preserves bytes, clears pending row
  insertRec.run(9202, "vid-move-target", "Target 1");
  const srcMove = path.join(videosRoot, "9201");
  const dstMove = path.join(videosRoot, "9202");
  fs.mkdirSync(srcMove, { recursive: true });
  fs.writeFileSync(path.join(srcMove, "cover-250.jpg"), "moved-proxy");
  insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9201`, "9202");

  // 2. Destination already exists: leaves BOTH folders and bytes untouched, never deletes live covers
  insertRec.run(9204, "vid-conflict-target", "Target 2");
  const srcConflict = path.join(videosRoot, "9203");
  const dstConflict = path.join(videosRoot, "9204");
  fs.mkdirSync(srcConflict, { recursive: true });
  fs.mkdirSync(dstConflict, { recursive: true });
  fs.writeFileSync(path.join(srcConflict, "cover-250.jpg"), "old-proxy");
  fs.writeFileSync(path.join(dstConflict, "cover-250.jpg"), "live-target-proxy");
  insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9203`, "9204");

  // 3. Source still live in Recordings: refuses to touch folder
  insertRec.run(9205, "vid-still-live", "Live Source");
  insertRec.run(9206, "vid-live-target", "Target 3");
  const srcLive = path.join(videosRoot, "9205");
  fs.mkdirSync(srcLive, { recursive: true });
  fs.writeFileSync(path.join(srcLive, "cover-250.jpg"), "still-live-proxy");
  insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9205`, "9206");

  // 4. Missing target recording: leaves source untouched
  const srcDeadTarget = path.join(videosRoot, "9207");
  fs.mkdirSync(srcDeadTarget, { recursive: true });
  fs.writeFileSync(path.join(srcDeadTarget, "cover-250.jpg"), "orphan-proxy");
  insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9207`, "9299");

  // 5. Missing source folder on disk (ENOENT): clears pending row cleanly
  insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9208`, "9202");

  // 6. Source still referenced by ArtworkSources: refuses to move
  const srcOwned = path.join(videosRoot, "9209");
  fs.mkdirSync(srcOwned, { recursive: true });
  fs.writeFileSync(path.join(srcOwned, "cover-250.jpg"), "owned-proxy");
  database.db.prepare("INSERT OR REPLACE INTO ArtworkSources(cover_entity, entity_id, cover_type, source_url) VALUES ('Video', '9209', 'cover', 'https://example.test/9209.jpg')").run();
  insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9209`, "9202");

  try {
    const summary = await maintenance.runRuntimeMaintenance();
    assert.equal(summary.videoCoverFoldersRelocated, 1);

    assert.equal(fs.existsSync(srcMove), false);
    assert.equal(fs.readFileSync(path.join(dstMove, "cover-250.jpg"), "utf8"), "moved-proxy");
    assert.equal(getPending("9201"), undefined);

    assert.equal(fs.readFileSync(path.join(srcConflict, "cover-250.jpg"), "utf8"), "old-proxy");
    assert.equal(fs.readFileSync(path.join(dstConflict, "cover-250.jpg"), "utf8"), "live-target-proxy");
    assert.equal(getPending("9203"), undefined);

    assert.equal(fs.readFileSync(path.join(srcLive, "cover-250.jpg"), "utf8"), "still-live-proxy");
    assert.equal(fs.existsSync(path.join(videosRoot, "9206")), false);
    assert.equal(getPending("9205"), undefined);

    assert.equal(fs.readFileSync(path.join(srcDeadTarget, "cover-250.jpg"), "utf8"), "orphan-proxy");
    assert.equal(getPending("9207"), undefined);

    assert.equal(getPending("9208"), undefined);

    assert.equal(fs.readFileSync(path.join(srcOwned, "cover-250.jpg"), "utf8"), "owned-proxy");
    assert.equal(getPending("9209"), undefined);

    // 7. Transient FS error keeps pending intent and retries cleanly
    insertRec.run(9211, "vid-retry-target", "Retry Target");
    const srcRetry = path.join(videosRoot, "9210");
    const dstRetry = path.join(videosRoot, "9211");
    fs.mkdirSync(srcRetry, { recursive: true });
    fs.writeFileSync(path.join(srcRetry, "cover-250.jpg"), "retry-proxy");
    insertPending.run(`${VIDEO_MEDIA_COVER_RELOCATE_PREFIX}9210`, "9211");

    const origRename = fs.promises.rename;
    let failOnce = true;
    t.mock.method(fs.promises, "rename", async (from: fs.PathLike, to: fs.PathLike) => {
      if (failOnce && String(from) === srcRetry) {
        failOnce = false;
        const err = new Error("busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origRename(from, to);
    });

    assert.equal(await reconcilePendingVideoMediaCoverFolders(), 0);
    assert.equal(getPending("9210"), "9211");
    assert.equal(fs.existsSync(srcRetry), true);

    assert.equal(await reconcilePendingVideoMediaCoverFolders(), 1);
    assert.equal(getPending("9210"), undefined);
    assert.equal(fs.existsSync(srcRetry), false);
    assert.equal(fs.readFileSync(path.join(dstRetry, "cover-250.jpg"), "utf8"), "retry-proxy");
  } finally {
    database.db.prepare("DELETE FROM ArtworkSources WHERE cover_entity = 'Video' AND entity_id = '9209'").run();
    database.db.prepare("DELETE FROM config WHERE key >= ? AND key < 'artwork.video_folder_relocate/'").run(VIDEO_MEDIA_COVER_RELOCATE_PREFIX);
    database.db.prepare("DELETE FROM Recordings WHERE id IN (9202, 9204, 9205, 9206, 9211)").run();
    for (const id of ["9201", "9202", "9203", "9204", "9205", "9206", "9207", "9209", "9210", "9211"]) {
      fs.rmSync(path.join(videosRoot, id), { recursive: true, force: true });
    }
  }
});

test("pruneOrphanDownloadFolders preserves aged active job_<id> folder when payload.path is unset", async () => {
  const { CommandQueueManager } = await import("./command-queue-manager.js");
  const { LIBRARY_STAGING_DIR_NAME } = await import("../download/download-routing.js");
  const { Config } = await import("../config/config.js");

  const musicRoot = path.join(root, "music-staging-test");
  fs.mkdirSync(musicRoot, { recursive: true });
  const origGetMusicPath = Config.getMusicPath.bind(Config);
  Config.getMusicPath = () => musicRoot;
  const origLibraryRoot = (database.db.prepare("SELECT root_path FROM Libraries WHERE name = 'Stereo'").get() as { root_path: string }).root_path;
  database.db.prepare("UPDATE Libraries SET root_path = ? WHERE name = 'Stereo'").run(musicRoot);

  const jobId = CommandQueueManager.push("DownloadAlbum", {
    provider: "deezer",
    providerId: "693606394",
    slot: "stereo",
  });
  const stagingRoot = path.join(musicRoot, LIBRARY_STAGING_DIR_NAME);
  const albumDir = path.join(stagingRoot, "albums", "deezer", "693606394");
  const jobDir = path.join(albumDir, `job_${jobId}`);
  fs.mkdirSync(jobDir, { recursive: true });
  const trackFile = path.join(jobDir, "01.flac");
  fs.writeFileSync(trackFile, "audio-bytes");

  const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(trackFile, twentyFiveHoursAgo, twentyFiveHoursAgo);
  fs.utimesSync(jobDir, twentyFiveHoursAgo, twentyFiveHoursAgo);
  fs.utimesSync(albumDir, twentyFiveHoursAgo, twentyFiveHoursAgo);

  try {
    maintenance.pruneOrphanDownloadFolders();
    assert.equal(fs.existsSync(trackFile), true, "active job_<id> media older than 24h must not be deleted via its parent dir");
    assert.equal(fs.existsSync(jobDir), true, "active job_<id> directory older than 24h must survive housekeeping");
  } finally {
    database.db.prepare("DELETE FROM commands WHERE id = ?").run(jobId);
    database.db.prepare("UPDATE Libraries SET root_path = ? WHERE name = 'Stereo'").run(origLibraryRoot);
    Config.getMusicPath = origGetMusicPath;
    fs.rmSync(musicRoot, { recursive: true, force: true });
  }
});

test("runRuntimeMaintenance prunes stale download.offer_bug.* rows", async () => {
  database.db.prepare(`
    INSERT OR REPLACE INTO config (key, value, description)
    VALUES ('download.offer_bug.deezer.track.stale-999', ?, 'Download failed after the provider preview still played')
  `).run(JSON.stringify({
    provider: "deezer",
    entityType: "track",
    providerId: "stale-999",
    detail: "Deezer requested quality unavailable: no media URL",
    at: "2026-12-24T00:00:00.000Z",
  }));

  try {
    await maintenance.runRuntimeMaintenance();
    const row = database.db.prepare("SELECT key FROM config WHERE key = 'download.offer_bug.deezer.track.stale-999'").get();
    assert.equal(row, undefined, "stale offer bug with no matching ProviderItems row must be pruned by housekeeping");
  } finally {
    database.db.prepare("DELETE FROM config WHERE key = 'download.offer_bug.deezer.track.stale-999'").run();
  }
});

