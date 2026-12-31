import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-curation-handlers-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../../database.js");
let queueModule: typeof import("../command-queue-manager.js");
let handlerModule: typeof import("./curation-handlers.js");
let curationModule: typeof import("../../music/curation-service.js");
let statisticsModule: typeof import("../../music/artist-statistics-service.js");
let eventsModule: typeof import("../app-events.js");
let planningControlModule: typeof import("../../music/acquisition-planning-control.js");

before(async () => {
  dbModule = await import("../../../database.js");
  dbModule.initDatabase();
  queueModule = await import("../command-queue-manager.js");
  handlerModule = await import("./curation-handlers.js");
  curationModule = await import("../../music/curation-service.js");
  statisticsModule = await import("../../music/artist-statistics-service.js");
  eventsModule = await import("../app-events.js");
  planningControlModule = await import("../../music/acquisition-planning-control.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM commands").run();
  dbModule.db.prepare("DELETE FROM runtime_controls").run();
});

test("global ApplyCuration clears only the provider-priority revision it processed", async () => {
  const firstRevision = planningControlModule.markAcquisitionPlanningStale();
  const context = {
    updateCommandDescription: () => undefined,
    yieldToEventLoop: async () => undefined,
  } as any;

  await handlerModule.handleApplyCuration({
    id: 100,
    name: queueModule.CommandNames.ApplyCuration,
    status: "started",
    payload: { providerPriorityRevision: firstRevision },
  } as any, context);
  assert.equal(planningControlModule.getPendingAcquisitionPlanningRevision(), null);

  const staleRevision = planningControlModule.markAcquisitionPlanningStale();
  const currentRevision = planningControlModule.markAcquisitionPlanningStale();
  await handlerModule.handleApplyCuration({
    id: 101,
    name: queueModule.CommandNames.ApplyCuration,
    status: "started",
    payload: { providerPriorityRevision: staleRevision },
  } as any, context);
  assert.equal(
    planningControlModule.getPendingAcquisitionPlanningRevision(),
    currentRevision,
    "a reorder made during curation must remain pending",
  );
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("CurateArtist emits completion without queueing DownloadMissing itself", async () => {
  const originalProcessAll = curationModule.CurationService.processAll;
  const originalRefresh = statisticsModule.ArtistStatisticsService.refreshAsync;
  (curationModule.CurationService as any).processAll = async () => undefined;
  (statisticsModule.ArtistStatisticsService as any).refreshAsync = async () => [];

  const completed = new Promise<any>((resolve) => {
    eventsModule.appEvents.once(eventsModule.AppEvent.ARTIST_CURATED, resolve);
  });
  try {
    await handlerModule.handleCurateArtist({
      id: 42,
      name: queueModule.CommandNames.CurateArtist,
      status: "started",
      refId: "artist-1",
      priority: 12,
      trigger: 2,
      payload: {
        artistId: "artist-1",
        artistName: "Bastille",
        workflow: "monitoring-intake",
      },
    } as any, {
      updateCommandDescription: () => undefined,
      formatArtistPhaseDescription: (_job: unknown, phase: string) => phase,
    } as any);
  } finally {
    (curationModule.CurationService as any).processAll = originalProcessAll;
    (statisticsModule.ArtistStatisticsService as any).refreshAsync = originalRefresh;
  }

  const event = await completed;
  assert.equal(event.artistId, "artist-1");
  assert.equal(event.workflow, "monitoring-intake");
  const queued = dbModule.db.prepare("SELECT COUNT(*) AS n FROM commands WHERE name = ?")
    .get(queueModule.CommandNames.DownloadMissing) as { n: number };
  assert.equal(queued.n, 0);
});

test("ApplyCuration persists failed artists and fails the command instead of reporting partial success", async () => {
  const { db } = dbModule;
  const { seedTestLibrary } = await import("../../../test-support/library-fixtures.js");
  const library = seedTestLibrary(db, { name: "Curation failure test", rootPath: tempDir });
  const artist = Number(db.prepare("INSERT INTO ArtistMetadata(mbid,name) VALUES('failure-artist','Failure artist')").run().lastInsertRowid);
  db.prepare("INSERT INTO LibraryArtists(library_id,artist_metadata_id,policy) VALUES(?,?,'all')").run(library, artist);
  const revision = planningControlModule.markAcquisitionPlanningStale();
  const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.ApplyCuration, { providerPriorityRevision: revision });
  const job = queueModule.CommandQueueManager.claimForExecution(id, "failure-test", 60000)!;
  const original = curationModule.CurationService.processAll;
  curationModule.CurationService.processAll = async () => { throw new Error("meaningful curation failure"); };
  try {
    await assert.rejects(handlerModule.handleApplyCuration(job as any, { updateCommandDescription: () => undefined, yieldToEventLoop: async () => undefined } as any), /Curation failed for 1 of 1 artists/);
    const payload = queueModule.CommandQueueManager.get(id)!.payload as any;
    assert.deepEqual(payload.curationFailures, [{ artistId: "failure-artist", artistName: "Failure artist", error: "meaningful curation failure" }]);
    assert.equal(planningControlModule.getPendingAcquisitionPlanningRevision(), revision);
  } finally {
    curationModule.CurationService.processAll = original;
    db.prepare("DELETE FROM LibraryArtists WHERE artist_metadata_id=?").run(artist);
    db.prepare("DELETE FROM ArtistMetadata WHERE id=?").run(artist);
    db.prepare("DELETE FROM Libraries WHERE id=?").run(library);
  }
});

test("an artist whose download is still running gets its own curation, and the command succeeds", async () => {
  const { db } = dbModule;
  const { seedTestLibrary } = await import("../../../test-support/library-fixtures.js");
  const { AcquisitionPlanInUseError } = await import("../../music/acquisition-plan-ownership.js");
  const library = seedTestLibrary(db, { name: "Curation wait test", rootPath: tempDir });
  const artist = Number(db.prepare("INSERT INTO ArtistMetadata(mbid,name) VALUES('waiting-artist','Waiting artist')").run().lastInsertRowid);
  db.prepare("INSERT INTO LibraryArtists(library_id,artist_metadata_id,policy) VALUES(?,?,'all')").run(library, artist);
  const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.ApplyCuration, {});
  const job = queueModule.CommandQueueManager.claimForExecution(id, "waiting-test", 60000)!;
  const original = curationModule.CurationService.processAll;
  curationModule.CurationService.processAll = async () => { throw new AcquisitionPlanInUseError(7); };
  try {
    await handlerModule.handleApplyCuration(job as any, { updateCommandDescription: () => undefined, yieldToEventLoop: async () => undefined } as any);
    const own = db.prepare("SELECT ref_id, status FROM commands WHERE name = ? AND ref_id = 'waiting-artist'").all(queueModule.CommandNames.CurateArtist);
    assert.deepEqual(own, [{ ref_id: "waiting-artist", status: "queued" }]);
    assert.equal((queueModule.CommandQueueManager.get(id)!.payload as any).description, "Curated 0 artist(s), 1 waiting for a download (1 total)");
  } finally {
    curationModule.CurationService.processAll = original;
    db.prepare("DELETE FROM LibraryArtists WHERE artist_metadata_id=?").run(artist);
    db.prepare("DELETE FROM ArtistMetadata WHERE id=?").run(artist);
    db.prepare("DELETE FROM Libraries WHERE id=?").run(library);
  }
});

test("ApplyCuration stops at the next artist when cancellation is requested", async () => {
  const { db } = dbModule;
  const { seedTestLibrary } = await import("../../../test-support/library-fixtures.js");
  const library = seedTestLibrary(db, { name: "Curation cancel test", rootPath: tempDir });
  const artist1 = Number(db.prepare("INSERT INTO ArtistMetadata(mbid,name) VALUES('cancel-artist-1','Cancel One')").run().lastInsertRowid);
  const artist2 = Number(db.prepare("INSERT INTO ArtistMetadata(mbid,name) VALUES('cancel-artist-2','Cancel Two')").run().lastInsertRowid);
  db.prepare("INSERT INTO LibraryArtists(library_id,artist_metadata_id,policy) VALUES(?,?,'all')").run(library, artist1);
  db.prepare("INSERT INTO LibraryArtists(library_id,artist_metadata_id,policy) VALUES(?,?,'all')").run(library, artist2);
  const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.ApplyCuration, {});
  const job = queueModule.CommandQueueManager.claimForExecution(id, "cancel-test", 60000)!;
  const original = curationModule.CurationService.processAll;
  const curated: string[] = [];
  curationModule.CurationService.processAll = async (artistId: string) => {
    curated.push(artistId);
    queueModule.CommandQueueManager.updateState(id, { workerId: "cancel-test", payloadPatch: { cancelRequested: true } });
    return { newAlbums: 0, upgradedAlbums: 0 };
  };
  try {
    await assert.rejects(
      handlerModule.handleApplyCuration(job as any, { updateCommandDescription: () => undefined, yieldToEventLoop: async () => undefined } as any),
      /cancellation requested/i,
    );
    assert.equal(curated.length, 1, "ApplyCuration must stop before starting the next artist after cancelRequested");
  } finally {
    curationModule.CurationService.processAll = original;
    db.prepare("DELETE FROM LibraryArtists WHERE artist_metadata_id IN (?, ?)").run(artist1, artist2);
    db.prepare("DELETE FROM ArtistMetadata WHERE id IN (?, ?)").run(artist1, artist2);
    db.prepare("DELETE FROM Libraries WHERE id=?").run(library);
  }
});

test("a restarted ApplyCuration goes on after the artists it had finished", async () => {
  const { db } = dbModule;
  const { seedTestLibrary } = await import("../../../test-support/library-fixtures.js");
  const library = seedTestLibrary(db, { name: "Curation restart test", rootPath: tempDir });
  for (let index = 1; index <= 12; index++) {
    const artist = db.prepare("INSERT INTO ArtistMetadata(mbid,name) VALUES(?,?)").run(`restart-${String(index).padStart(2, "0")}`, `Artist ${index}`).lastInsertRowid;
    db.prepare("INSERT INTO LibraryArtists(library_id,artist_metadata_id,policy) VALUES(?,?,'all')").run(library, artist);
  }
  const id = queueModule.CommandQueueManager.push(queueModule.CommandNames.ApplyCuration, {});
  db.prepare("UPDATE commands SET attempt = 2 WHERE id = ?").run(id);
  const job = queueModule.CommandQueueManager.claimForExecution(id, "restart-test", 60000)!;
  const context = { updateCommandDescription: () => undefined, yieldToEventLoop: async () => undefined } as any;
  const original = curationModule.CurationService.processAll;
  let curated: string[] = [];
  let payloadAtRestart: any;
  curationModule.CurationService.processAll = (async (artistId: string) => {
    curated.push(artistId);
    if (artistId === "restart-02") throw new Error("could not curate");
    if (artistId === "restart-12") {
      payloadAtRestart ??= JSON.parse((db.prepare("SELECT payload FROM commands WHERE id=?").get(id) as { payload: string }).payload);
    }
    return { newAlbums: 0, upgradedAlbums: 0 };
  }) as typeof original;
  try {
    await assert.rejects(handlerModule.handleApplyCuration(job as any, context), /failed for 1 of 12 artists/);
    assert.equal(curated.length, 12);
    assert.deepEqual(queueModule.CommandQueueManager.recoverInterruptedJobsByTypes({
      types: [queueModule.CommandNames.ApplyCuration], reason: "process restarted", maxAttempts: 3,
    }), { requeued: 1, failed: 0 }, "a third restart does not stop a curation that gets on");

    curated = [];
    await assert.rejects(
      handlerModule.handleApplyCuration({ ...job, payload: payloadAtRestart } as any, context),
      /failed for 1 of 12 artists: Artist 2/,
    );
    assert.deepEqual(curated, ["restart-12"]);

    curated = [];
    const finished = queueModule.CommandQueueManager.get(id)!;
    await assert.rejects(handlerModule.handleApplyCuration({ ...job, payload: finished.payload } as any, context));
    assert.equal(curated.length, 12, "running it again later covers everybody");
  } finally {
    curationModule.CurationService.processAll = original;
    db.prepare("DELETE FROM LibraryArtists WHERE library_id=?").run(library);
    db.prepare("DELETE FROM ArtistMetadata WHERE mbid LIKE 'restart-%'").run();
    db.prepare("DELETE FROM Libraries WHERE id=?").run(library);
  }
});
