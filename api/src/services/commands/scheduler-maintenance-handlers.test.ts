import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-config-prune-handler-"));
process.env.DB_PATH = path.join(tempDir, "config-prune-handler.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let maintenanceModule: typeof import("./scheduler-maintenance-handlers.js");
let dbModule: typeof import("../../database.js");

before(async () => {
  dbModule = await import("../../database.js");
  maintenanceModule = await import("./scheduler-maintenance-handlers.js");
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function configPruneJob(refreshArtworkPreference: boolean) {
  return {
    id: 1,
    name: "ConfigPrune",
    payload: refreshArtworkPreference ? { refreshArtworkPreference: true } : {},
    status: "started",
    progress: 0,
    priority: 0,
    attempts: 1,
    created_at: new Date(0).toISOString(),
  } as any;
}

test("ordinary ConfigPrune keeps missing-only local repair", async () => {
  const events: string[] = [];
  const progress: string[] = [];
  await maintenanceModule.runConfigPruneMaintenance(configPruneJob(false), {
    updateCommandDescription: update => progress.push(String(update.description)),
  }, {
    pruneDisabledMetadata: async () => { events.push("prune"); },
    reconcileLibraryMetadata: async options => {
      events.push("reconcile");
      assert.equal(options.repairMissingOnly,true);
      assert.equal(options.writeEmbeddedMediaMetadata,false);
      return {downloaded:0,failed:0,skipped:0};
    },
  });
  assert.deepEqual(events,["prune","reconcile"]);
  assert.deepEqual(progress,[]);
});

test("artwork preference uses one library reconciliation with live detail and honest completion", async () => {
  const events: string[] = [];
  const progress: Array<{progress?:number;description?:string}> = [];
  await maintenanceModule.runConfigPruneMaintenance(configPruneJob(true), {
    updateCommandDescription: update => progress.push({...update}),
  }, {
    pruneDisabledMetadata: async () => {events.push("prune");},
    reconcileLibraryMetadata: async options => {
      events.push("reconcile");
      assert.equal(options.repairMissingOnly,false);
      assert.equal(options.writeEmbeddedMediaMetadata,true);
      options.onProgress?.("The Example Artist - checking album sidecars (1/2)");
      return {downloaded:2,failed:0,skipped:4};
    },
  });
  assert.deepEqual(events,["prune","reconcile"]);
  assert.equal(progress.at(-1)?.progress,100);
  assert.match(String(progress.at(-1)?.description),/reconciled 2 library metadata file\(s\), 0 failed/);
  assert.ok(progress.some(update => update.description?.includes("The Example Artist")));
});

test("artwork preference library failures cannot report a fully applied source switch", async () => {
  const progress: Array<{progress?:number}> = [];
  await assert.rejects(maintenanceModule.runConfigPruneMaintenance(configPruneJob(true), {
    updateCommandDescription: update => progress.push(update),
  }, {
    pruneDisabledMetadata: async () => {},
    reconcileLibraryMetadata: async () => ({downloaded:0,skipped:0,failed:1}),
  }), /Artwork preference update incomplete/);
  assert.equal(progress.some(update => update.progress === 100),false);
});

test("scoped artwork reapply reconciles only the named artists", async () => {
  const events: string[] = [];
  const progress: Array<{progress?:number;description?:string}> = [];
  await maintenanceModule.runConfigPruneMaintenance({
    ...configPruneJob(true),
    payload: { refreshArtworkPreference: true, artistIds: ["artist-b", "artist-a", "artist-b", " "] },
  }, {
    updateCommandDescription: update => progress.push({...update}),
  }, {
    pruneDisabledMetadata: async () => { events.push("prune"); },
    reconcileLibraryMetadata: async () => { events.push("library"); return {downloaded:0,failed:0,skipped:0}; },
    reconcileArtistMetadata: async (artistId, options) => {
      events.push(artistId);
      assert.equal(options.repairMissingOnly,false);
      assert.equal(options.writeEmbeddedMediaMetadata,true);
      return {downloaded:1,failed:0,skipped:0};
    },
  });
  assert.deepEqual(events,["artist-b","artist-a"],"no library-wide pass and each artist once");
  assert.match(String(progress.at(-1)?.description),/reconciled 2 library metadata file\(s\), 0 failed/);
});

test("CompactDatabase removes a large catalog nobody follows, and says so", async () => {
  dbModule.initDatabase();
  const { db } = dbModule;
  const { CommandNames, CommandQueueManager } = await import("./command-queue-manager.js");
  const { CommandTrigger } = await import("./command-trigger.js");
  db.prepare("INSERT INTO ArtistMetadata (id, mbid, name) VALUES (1, 'followed', 'Bastille'), (2, 'other', 'Someone else')").run();
  const libraryId = db.prepare("SELECT MIN(id) FROM Libraries").pluck().get();
  db.prepare("INSERT INTO LibraryArtists (library_id, artist_metadata_id, policy) VALUES (?, 1, 'all')").run(libraryId);
  const addAlbum = db.prepare("INSERT INTO Albums (mbid, artist_metadata_id, artist_mbid, title, primary_type) VALUES (?, ?, ?, 'Album', 'Album')");
  addAlbum.run("kept", 1, "followed");
  for (let start = 0; start < 5_100; start += 300) {
    db.transaction(() => { for (let index = start; index < start + 300; index++) addAlbum.run(`unused-${index}`, 2, "other"); })();
  }

  const compact = async (trigger: number) => {
    const id = CommandQueueManager.push(CommandNames.CompactDatabase, {}, undefined, 0, trigger);
    const job = CommandQueueManager.claimForExecution(id, "compact-owner", 60_000)!;
    let description = "";
    await maintenanceModule.runLowCouplingMaintenanceJob(job, {
      updateCommandDescription: (update: { description?: string }) => { description = String(update.description ?? description); },
    } as never);
    assert.equal(CommandQueueManager.complete(id, "compact-owner"), true, "the claim survives the rewrite");
    return description;
  };

  assert.match(await compact(CommandTrigger.Scheduled), /Removed 5100 albums of artists you do not follow/);
  assert.deepEqual(db.prepare("SELECT mbid FROM Albums").pluck().all(), ["kept"]);
  assert.deepEqual(db.prepare("SELECT name FROM ArtistMetadata").pluck().all(), ["Bastille"]);
  assert.equal(await compact(CommandTrigger.Scheduled), "Too little free space to compact");
  assert.match(await compact(CommandTrigger.Manual), /^Database compacted from [\d.]+ GB to [\d.]+ GB$/);
});

test("BackupDatabase reports worker phases and honours command cancellation", async () => {
  dbModule.initDatabase();
  const { CommandNames, CommandQueueManager } = await import("./command-queue-manager.js");
  const { CommandTrigger } = await import("./command-trigger.js");
  const { BACKUPS_DIR } = await import("../database/backup-files.js");

  const id = CommandQueueManager.push(CommandNames.BackupDatabase, {}, undefined, 0, CommandTrigger.Manual);
  const job = CommandQueueManager.claimForExecution(id, "backup-owner", 60_000)!;
  const updates: Array<{ progress?: number; description?: string }> = [];

  await maintenanceModule.runLowCouplingMaintenanceJob(job, {
    updateCommandDescription: (update) => {
      updates.push({ ...update });
    },
  });

  const descriptions = updates.map((u) => String(u.description ?? ""));
  const expectedPhases = [
    "Copying database",
    "Checkpointing WAL",
    "Checking backup integrity",
    "Checking foreign keys",
  ];
  let lastIndex = -1;
  for (const phase of expectedPhases) {
    const foundIndex = descriptions.indexOf(phase);
    assert.ok(foundIndex > lastIndex, `expected phase "${phase}" in order in ${JSON.stringify(descriptions)}`);
    lastIndex = foundIndex;
  }
  assert.equal(updates.at(-1)?.progress, 100);
  assert.match(String(updates.at(-1)?.description), /^Created database backup discogenius_backup_/);
  assert.equal(CommandQueueManager.complete(id, "backup-owner"), true);

  // Cancelling a running BackupDatabase command aborts between phases and removes .partial files.
  const cancelId = CommandQueueManager.push(CommandNames.BackupDatabase, {}, undefined, 0, CommandTrigger.Manual);
  const cancelJob = CommandQueueManager.claimForExecution(cancelId, "backup-cancel-owner", 60_000)!;
  const cancelUpdates: Array<{ progress?: number; description?: string }> = [];

  await assert.rejects(
    maintenanceModule.runLowCouplingMaintenanceJob(cancelJob, {
      updateCommandDescription: (update) => {
        cancelUpdates.push({ ...update });
        if (update.description === "Checkpointing WAL") {
          CommandQueueManager.updateState(cancelId, {
            workerId: "backup-cancel-owner",
            payloadPatch: { cancelRequested: true },
          });
        }
      },
    }),
    /cancel/i,
  );

  assert.equal(cancelUpdates.some((u) => u.progress === 100), false);
  assert.equal(
    fs.readdirSync(BACKUPS_DIR).filter((name) => name.includes(".db.partial")).length,
    0,
    "cancelled BackupDatabase command must remove .partial files",
  );
  CommandQueueManager.cancel(cancelId, "backup-cancel-owner");
});
