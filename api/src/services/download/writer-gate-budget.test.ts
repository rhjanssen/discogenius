import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import {
  closeActiveSchemaDb,
  openActiveSchemaDb,
  prepareActiveSchemaEnv,
} from "../../test-support/active-schema-fixture.js";
import { seedTestLibrary } from "../../test-support/library-fixtures.js";

const { tempDir } = prepareActiveSchemaEnv("writer-gate-budget");
const { db, dbModule } = await openActiveSchemaDb();
const testLibraryId = seedTestLibrary(db, { name: "Budget Library", rootPath: tempDir });
const {
  DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
  isSqliteWriteMutexHeld,
  resetSqliteWriteMutexStatsForTests,
  sqliteWriteHoldBudgetMs,
  sqliteWriteMutexDiagnostics,
} = await import("../../database/sqlite-write-mutex.js");
const {
  captureSqliteWriteLockLabels,
  takeSqliteWriteLockLabels,
} = await import("../commands/worker/sqlite-write-lock.js");
const { appEvents, AppEvent } = await import("../commands/app-events.js");
const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
const {
  recordProviderAuthFailure,
  recordProviderAuthOk,
} = await import("../providers/provider-auth-state.js");
const { DownloadProcessor } = await import("./download-processor.js");
const { DownloadWaitQueue } = await import("./download-wait-queue.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

beforeEach(() => {
  db.prepare("DELETE FROM DownloadQueue").run();
  db.prepare("DELETE FROM commands").run();
  db.prepare("DELETE FROM ProviderAuthState").run();
  resetSqliteWriteMutexStatsForTests();
  captureSqliteWriteLockLabels(false);
});

function seedQueuedAlbums(count: number): void {
  const insert = db.prepare(`
    INSERT INTO DownloadQueue (
      ref_key, media_kind, command_name, plan_id, library_id, edition_id, track_ids,
      provider, provider_id, artist_id, album_id,
      title, artist, cover, quality, slot, payload,
      queue_order, priority, trigger
    ) VALUES (?, 'album', 'DownloadAlbum', NULL, 1, NULL, '[]', ?, ?, 'artist-1', ?, ?, 'Budget Artist', NULL, 'LOSSLESS', 'stereo', ?, ?, 0, 1)
  `);
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const provider = i < count - 50 ? "tidal" : "deezer";
      const payload = JSON.stringify({
        provider,
        providerId: `budget-album-${i}`,
        title: `Budget Album ${i}`,
        artist: "Budget Artist",
        slot: "stereo",
      });
      insert.run(
        `album:${provider}:budget-${i}`,
        provider,
        `budget-album-${i}`,
        `album-${i}`,
        `Budget Album ${i}`,
        payload,
        i + 1,
      );
    }
  })();
}

test("provider-auth-state persists auth row in one gate and stamps/clears 2,500 queued rows in bounded chunks", async () => {
  seedQueuedAlbums(2500);
  captureSqliteWriteLockLabels(true);

  await recordProviderAuthFailure("tidal", "Tidal login expired (token has expired).");
  const failLabels = takeSqliteWriteLockLabels();
  assert.equal(failLabels[0], "provider-auth:needs-reauth");
  const stampChunks = failLabels.filter((label) => label === "provider-auth:stamp-held");
  assert.ok(stampChunks.length >= 20, `expected chunked stamping across 2,450 rows, got ${stampChunks.length} chunks`);

  const stampedTidal = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM DownloadQueue
    WHERE provider = 'tidal' AND json_extract(payload, '$.authHold.provider') = 'tidal'
      AND json_extract(payload, '$.authHold.message') IS NOT NULL
  `).get() as { n: number }).n);
  const stampedDeezer = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM DownloadQueue
    WHERE provider = 'deezer' AND json_extract(payload, '$.authHold') IS NOT NULL
  `).get() as { n: number }).n);
  assert.equal(stampedTidal, 2450, "every tidal wait row must have authHold stamped");
  assert.equal(stampedDeezer, 0, "deezer wait rows must not be stamped by tidal failure");

  await recordProviderAuthOk("tidal", { force: true });
  const okLabels = takeSqliteWriteLockLabels();
  assert.equal(okLabels[0], "provider-auth:ok");
  const clearChunks = okLabels.filter((label) => label === "provider-auth:clear-held");
  assert.ok(clearChunks.length >= 20, `expected chunked clearing across 2,450 rows, got ${clearChunks.length} chunks`);

  const remainingHeld = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM DownloadQueue
    WHERE json_extract(payload, '$.authHold') IS NOT NULL
  `).get() as { n: number }).n);
  assert.equal(remainingHeld, 0, "every authHold must be cleared after provider auth recovery");

  const diag = sqliteWriteMutexDiagnostics();
  assert.ok(
    diag.longestHoldMs <= DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
    `expected all auth holds <= ${DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS}ms, got ${diag.longestHoldMs}ms (${diag.longestHoldLabel})`,
  );
  captureSqliteWriteLockLabels(false);
});

test("download:progress releases the writer mutex before emitting COMMAND_UPDATED", () => {
  const commandId = Number(db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, worker_id, started_at, priority, trigger)
    VALUES ('DownloadAlbum', 'progress-test-1', ?, 'started', 'worker-1', CURRENT_TIMESTAMP, 0, 1)
  `).run(JSON.stringify({
    provider: "tidal",
    providerId: "progress-test-1",
    title: "Progress Album",
    artist: "Progress Artist",
    slot: "stereo",
  })).lastInsertRowid);

  let eventFired = false;
  let mutexHeldDuringEvent: boolean | null = null;
  const listener = (event: { id: number }) => {
    if (event.id !== commandId) return;
    eventFired = true;
    mutexHeldDuringEvent = isSqliteWriteMutexHeld();
  };
  appEvents.on(AppEvent.COMMAND_UPDATED, listener);

  try {
    const processor = new DownloadProcessor();
    const ok = (processor as any).tryWriteDownloadState(
      commandId,
      { progress: 42, state: "downloading", statusMessage: "Downloading track 3/7" },
      "worker-1",
    );
    assert.equal(ok, true);
    assert.equal(eventFired, true, "expected COMMAND_UPDATED event to fire");
    assert.equal(mutexHeldDuringEvent, false, "download:progress must not hold SQLite write mutex while listeners run");
  } finally {
    appEvents.off(AppEvent.COMMAND_UPDATED, listener);
  }
});

test("processQueue admits from 2,500 queued albums outside one long write gate and stays under 250ms per hold", async () => {
  seedQueuedAlbums(2500);
  const processor = new DownloadProcessor();
  (processor as any).suspended = false;
  (processor as any).isPaused = false;
  (processor as any).probeDeezerQueueAuth = async () => {};

  let dispatchCount = 0;
  let mutexHeldDuringDispatch: boolean | null = null;
  const dispatchedProviderIds: string[] = [];
  (processor as any).dispatchDownloadPhase = async (job: { id: number; payload: { provider?: string; providerId?: string } }) => {
    dispatchCount += 1;
    dispatchedProviderIds.push(String(job.payload?.providerId || ""));
    mutexHeldDuringDispatch = isSqliteWriteMutexHeld();
    // Register active download slot so the while loop sees this provider as busy.
    (processor as any).activeDownloads.set(job.id, {
      provider: String(job.payload?.provider || "tidal"),
      type: "album",
      providerId: `job-${job.id}`,
      workerId: "test-worker",
      abortController: new AbortController(),
      cancelRequested: false,
    });
  };

  captureSqliteWriteLockLabels(true);
  await processor.processQueue(true);
  const labels = takeSqliteWriteLockLabels();
  captureSqliteWriteLockLabels(false);

  assert.equal(dispatchCount, 3, "expected two tidal albums and one deezer album");
  assert.deepEqual(dispatchedProviderIds, ["budget-album-0", "budget-album-1", "budget-album-2450"], "admission must respect queue_order per provider");
  const claimedRows = db.prepare("SELECT id, command_id FROM DownloadQueue WHERE command_id IS NOT NULL ORDER BY queue_order ASC").all() as Array<{ id: number; command_id: number }>;
  const commandRows = db.prepare("SELECT id FROM commands WHERE name LIKE 'Download%'").all() as Array<{ id: number }>;
  assert.equal(claimedRows.length, 3, "expected exactly three claimed wait rows");
  assert.equal(commandRows.length, claimedRows.length, "expected one command per claimed wait row");
  assert.deepEqual(
    claimedRows.map((row) => row.command_id).sort((a, b) => a - b),
    commandRows.map((row) => row.id).sort((a, b) => a - b),
  );
  assert.equal(mutexHeldDuringDispatch, false, "dispatchDownloadPhase must run outside the write gate");
  assert.equal(
    labels.includes("download:schedule"),
    false,
    `processQueue must not wrap whole admission in download:schedule; saw labels: ${labels.join(", ")}`,
  );
  assert.ok(labels.includes("download:claim"), `expected short download:claim grant; saw: ${labels.join(", ")}`);

  const diag = sqliteWriteMutexDiagnostics();
  assert.ok(
    diag.longestHoldMs <= DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS,
    `expected max hold <= ${DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS}ms on 2,500 queued albums, got ${diag.longestHoldMs}ms (${diag.longestHoldLabel})`,
  );
});

test("pause that lands during the admission claim does not dispatch and releases the claim", async () => {
  seedQueuedAlbums(3);
  const processor = new DownloadProcessor();
  (processor as any).suspended = false;
  (processor as any).isPaused = false;
  (processor as any).probeDeezerQueueAuth = async () => {};

  let dispatchCount = 0;
  (processor as any).dispatchDownloadPhase = async () => { dispatchCount += 1; };

  const original = DownloadWaitQueue.commitPlannedClaim.bind(DownloadWaitQueue);
  let pausedDuringClaim = false;
  (DownloadWaitQueue as any).commitPlannedClaim = (winner: unknown) => {
    const result = original(winner as never);
    // Operator pauses while admission is inside the download:claim gate.
    (processor as any).isPaused = true;
    pausedDuringClaim = true;
    return result;
  };
  try {
    await processor.processQueue(true);
  } finally {
    (DownloadWaitQueue as any).commitPlannedClaim = original;
  }

  assert.equal(pausedDuringClaim, true, "expected admission to reach the claim");
  assert.equal(dispatchCount, 0, "no provider download may start after a pause");
  const started = Number((db.prepare("SELECT count(*) AS n FROM commands WHERE name LIKE 'Download%'").get() as { n: number }).n);
  assert.equal(started, 0, "claimed-but-unstarted commands are released back to the wait queue");
  const waiting = Number((db.prepare("SELECT count(*) AS n FROM DownloadQueue WHERE command_id IS NULL").get() as { n: number }).n);
  assert.equal(waiting, 3, "all wait rows stay queued");
});

test("interleaving: applyAdmissionReasonUpdate preserves concurrent authHold payload writes", () => {
  const wait = DownloadWaitQueue.enqueue({
    refKey: "interleave-reason-auth",
    mediaKind: "album",
    commandName: "DownloadAlbum",
    planId: 999999,
    provider: "tidal",
    providerId: "interleave-album-1",
    title: "Interleave Album",
    payload: { provider: "tidal", providerId: "interleave-album-1", libraryId: 999999, releaseMbid: "missing" },
    notify: false,
  });

  // Plan outside the gate before authHold is stamped.
  const plan = DownloadWaitQueue.planNextPage();
  assert.equal(plan.reasonUpdates.length, 1);
  assert.equal(plan.reasonUpdates[0]?.wait.id, wait.id);

  // Concurrent writer stamps $.authHold onto the same DownloadQueue row.
  db.prepare(`
    UPDATE DownloadQueue
    SET payload = json_set(payload, '$.authHold', json(?))
    WHERE id = ?
  `).run(JSON.stringify({ provider: "tidal", message: "Waiting for Tidal login" }), wait.id);

  // Applying the planned reason update must not clobber $.authHold.
  DownloadWaitQueue.applyAdmissionReasonUpdate(plan.reasonUpdates[0]!.wait, plan.reasonUpdates[0]!.reason);

  const row = db.prepare("SELECT payload FROM DownloadQueue WHERE id = ?").get(wait.id) as { payload: string };
  const parsed = JSON.parse(row.payload);
  assert.equal(parsed.acquisitionWaitReason, plan.reasonUpdates[0]!.reason);
  assert.deepEqual(parsed.authHold, { provider: "tidal", message: "Waiting for Tidal login" });
});

test("interleaving: commitPlannedClaim rejects a wait row modified between plan and commit", () => {
  const wait = DownloadWaitQueue.enqueue({
    refKey: "interleave-stale-claim",
    mediaKind: "album",
    commandName: "DownloadAlbum",
    provider: "tidal",
    providerId: "orig-provider-id",
    title: "Original Album",
    payload: { provider: "tidal", providerId: "orig-provider-id", type: "album" },
    notify: false,
  });

  const plan = DownloadWaitQueue.planNextPage();
  assert.equal(plan.winner?.wait.id, wait.id);

  // Mutate the wait row between planNextPage and commitPlannedClaim.
  db.prepare(`
    UPDATE DownloadQueue
    SET provider_id = 'mutated-provider-id',
        payload = json_set(payload, '$.providerId', 'mutated-provider-id')
    WHERE id = ?
  `).run(wait.id);

  const claimed = DownloadWaitQueue.commitPlannedClaim(plan.winner!);
  assert.equal(claimed, null, "stale planned verdict must be skipped instead of claiming mutated row");

  const cmdCount = Number((db.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n);
  assert.equal(cmdCount, 0, "no command should be pushed for a stale verdict");
  const after = DownloadWaitQueue.get(wait.id)!;
  assert.equal(after.command_id, null, "wait row must remain unclaimed for re-planning");
});

test("interleaving: provider-auth stamping and clearing converge after a crash between persistRow and chunk writes", async () => {
  seedQueuedAlbums(60);

  // Simulate crash right after persistRow(needs_reauth) before stampHeld ran.
  db.prepare(`
    INSERT INTO ProviderAuthState (provider, status, last_error, since, notified_status, updated_at)
    VALUES ('tidal', 'needs_reauth', 'Tidal login expired (token has expired).', CURRENT_TIMESTAMP, 'needs_reauth', CURRENT_TIMESTAMP)
  `).run();

  const unstampedBefore = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM DownloadQueue
    WHERE provider = 'tidal' AND json_extract(payload, '$.authHold') IS NULL
  `).get() as { n: number }).n);
  assert.ok(unstampedBefore > 0);

  // Re-running recordProviderAuthFailure must converge and stamp the missing rows.
  await recordProviderAuthFailure("tidal", "Tidal login expired (token has expired).");
  const unstampedAfter = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM DownloadQueue
    WHERE provider = 'tidal' AND json_extract(payload, '$.authHold') IS NULL
  `).get() as { n: number }).n);
  assert.equal(unstampedAfter, 0, "re-running failure must repair unstamped wait rows");

  // Simulate crash right after persistRow(ok) before clearHeld ran.
  db.prepare(`
    UPDATE ProviderAuthState
    SET status = 'ok', last_error = NULL, last_ok_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE provider = 'tidal'
  `).run();

  // Re-running steady-state recordProviderAuthOk must converge and clear leftover authHold.
  await recordProviderAuthOk("tidal");
  const leftoverHeld = Number((db.prepare(`
    SELECT COUNT(*) AS n FROM DownloadQueue
    WHERE json_extract(payload, '$.authHold') IS NOT NULL
  `).get() as { n: number }).n);
  assert.equal(leftoverHeld, 0, "steady-state auth ok must clear leftover authHold rows");
});

test("download:progress preserves concurrent payload keys and flushes pending throttled overlay", () => {
  const commandId = Number(db.prepare(`
    INSERT INTO commands (name, ref_id, payload, status, worker_id, started_at, priority, trigger)
    VALUES ('DownloadAlbum', 'atomic-progress-1', ?, 'started', 'worker-1', CURRENT_TIMESTAMP, 0, 1)
  `).run(JSON.stringify({
    provider: "tidal",
    providerId: "atomic-progress-1",
    title: "Atomic Progress Album",
    artist: "Progress Artist",
    slot: "stereo",
  })).lastInsertRowid);

  // Create a throttled overlay (unflushed in-memory description).
  CommandQueueManager.updateProgressMessage(commandId, {
    progress: 15,
    description: "overlay-description",
    workerId: "worker-1",
  });

  // Concurrent writer sets cancelRequested directly in SQL.
  db.prepare(`
    UPDATE commands
    SET payload = json_set(payload, '$.cancelRequested', json('true'))
    WHERE id = ?
  `).run(commandId);

  const processor = new DownloadProcessor();
  const ok = (processor as any).tryWriteDownloadState(
    commandId,
    { progress: 42, state: "downloading", statusMessage: "Downloading track 3/7" },
    "worker-1",
  );
  assert.equal(ok, true);

  const row = db.prepare("SELECT progress, payload FROM commands WHERE id = ?").get(commandId) as {
    progress: number;
    payload: string;
  };
  const payload = JSON.parse(row.payload);
  assert.equal(row.progress, 42);
  assert.equal(payload.cancelRequested, true, "atomic SQL payload update must preserve concurrent cancelRequested");
  assert.equal(payload.description, "overlay-description", "pending throttled overlay must be flushed before clearCommandOverlay");
  assert.equal(payload.downloadState?.progress, 42);
});

test("SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER scales the hold budget in test runtimes", () => {
  const prev = process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER;
  try {
    delete process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER;
    assert.equal(sqliteWriteHoldBudgetMs("test:multiplier"), DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS * 2);
    process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER = "1";
    assert.equal(sqliteWriteHoldBudgetMs("test:multiplier"), DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS);
    process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER = "3";
    assert.equal(sqliteWriteHoldBudgetMs("test:multiplier"), DEFAULT_SQLITE_WRITE_HOLD_BUDGET_MS * 3);
  } finally {
    if (prev === undefined) delete process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER;
    else process.env.SQLITE_WRITE_HOLD_BUDGET_MULTIPLIER = prev;
  }
});

test("real plan_id rows admit in queue order, create one command per claim, and reject invalidated plans between plan and commit", async () => {
  db.exec(`
    DELETE FROM AcquisitionPlanTracks;
    DELETE FROM AcquisitionPlanSources;
    DELETE FROM AcquisitionPlans;
    DELETE FROM LibraryEditions;
    DELETE FROM ProviderItemAudioVariants;
    DELETE FROM ProviderTrackMatches;
    DELETE FROM ProviderEditionMatches;
    DELETE FROM ProviderItems;
    DELETE FROM Tracks;
    DELETE FROM Recordings;
    DELETE FROM AlbumEditions;
    DELETE FROM Albums;
    DELETE FROM ArtistMetadata;
    INSERT INTO ArtistMetadata(id,mbid,name) VALUES(101,'budget-artist','Budget Artist');
    INSERT INTO Albums(id,mbid,artist_mbid,title) VALUES(101,'budget-rg-1','budget-artist','Plan Album 1'),(102,'budget-rg-2','budget-artist','Plan Album 2');
    INSERT INTO AlbumEditions(id,mbid,release_group_mbid,artist_mbid,title)
      VALUES(101,'budget-rel-1','budget-rg-1','budget-artist','Plan Edition 1'),(102,'budget-rel-2','budget-rg-2','budget-artist','Plan Edition 2');
    INSERT INTO Recordings(id,mbid,title) VALUES(101,'budget-rec-1','Track 1'),(102,'budget-rec-2','Track 2');
    INSERT INTO Tracks(id,mbid,album_edition_id,recording_id,release_mbid,recording_mbid,medium_position,position,title)
      VALUES(101,'budget-trk-1',101,101,'budget-rel-1','budget-rec-1',1,1,'Track 1'),
            (102,'budget-trk-2',102,102,'budget-rel-2','budget-rec-2',1,1,'Track 2');
    INSERT INTO ProviderItems(id,provider,entity_type,provider_id)
      VALUES(101,'tidal','release','tidal-rel-101'),(102,'tidal','track','tidal-trk-101'),
            (103,'deezer','release','deezer-rel-102'),(104,'deezer','track','deezer-trk-102');
    INSERT INTO ProviderEditionMembers(id,provider_edition_item_id,member_item_id,medium_position,position)
      VALUES(101,101,102,1,1),(102,103,104,1,1);
    INSERT INTO ProviderEditionMatches(id,provider_edition_item_id,edition_id,relation,match_state,decision_source,confidence,method,matcher_version)
      VALUES(101,101,101,'exact','accepted','automatic',1,'test',5),(102,103,102,'exact','accepted','automatic',1,'test',5);
    INSERT INTO ProviderTrackMatches(id,provider_track_item_id,provider_edition_member_id,recording_id,match_state,decision_source,confidence,method,matcher_version)
      VALUES(101,102,101,101,'accepted','automatic',1,'test',5),(102,104,102,102,'accepted','automatic',1,'test',5);
    INSERT INTO ProviderItemAudioVariants(id,provider_item_id,variant_key,quality_class)
      VALUES(101,102,'lossless','lossless'),(102,104,'lossless','lossless');
  `);
  const plan1 = Number(db.prepare(`
    INSERT INTO AcquisitionPlans(library_id,edition_id,provider,composition,download_mode,state,plan_key,coverage,target_track_count,quality_tier,planner_version,policy_hash,computed_at)
    VALUES(?,101,'tidal','single_source','album','current','plan-101',1,1,'lossless',1,'policy',CURRENT_TIMESTAMP)
  `).run(testLibraryId).lastInsertRowid);
  const src1 = Number(db.prepare("INSERT INTO AcquisitionPlanSources(plan_id,provider_edition_match_id,role,sort_order) VALUES(?,101,'primary',0)").run(plan1).lastInsertRowid);
  db.prepare("INSERT INTO AcquisitionPlanTracks(plan_id,track_id,source_id,provider_track_match_id,provider_audio_variant_id) VALUES(?,101,?,101,101)").run(plan1, src1);
  db.prepare("INSERT INTO LibraryEditions(library_id,edition_id,selection_mode,curation_version,preferred_plan_key) VALUES(?,101,'auto',1,'plan-101')").run(testLibraryId);

  const plan2 = Number(db.prepare(`
    INSERT INTO AcquisitionPlans(library_id,edition_id,provider,composition,download_mode,state,plan_key,coverage,target_track_count,quality_tier,planner_version,policy_hash,computed_at)
    VALUES(?,102,'deezer','single_source','album','current','plan-102',1,1,'lossless',1,'policy',CURRENT_TIMESTAMP)
  `).run(testLibraryId).lastInsertRowid);
  const src2 = Number(db.prepare("INSERT INTO AcquisitionPlanSources(plan_id,provider_edition_match_id,role,sort_order) VALUES(?,102,'primary',0)").run(plan2).lastInsertRowid);
  db.prepare("INSERT INTO AcquisitionPlanTracks(plan_id,track_id,source_id,provider_track_match_id,provider_audio_variant_id) VALUES(?,102,?,102,102)").run(plan2, src2);
  db.prepare("INSERT INTO LibraryEditions(library_id,edition_id,selection_mode,curation_version,preferred_plan_key) VALUES(?,102,'auto',1,'plan-102')").run(testLibraryId);

  const wait1 = DownloadWaitQueue.enqueue({
    refKey: `plan:${plan1}`,
    mediaKind: "album",
    commandName: "DownloadAlbum",
    planId: plan1,
    provider: "tidal",
    providerId: "tidal-rel-101",
    title: "Plan Edition 1",
    payload: { provider: "tidal", libraryId: testLibraryId, releaseMbid: "budget-rel-1", acquisitionPlanId: plan1 },
    notify: false,
  });
  const wait2 = DownloadWaitQueue.enqueue({
    refKey: `plan:${plan2}`,
    mediaKind: "album",
    commandName: "DownloadAlbum",
    planId: plan2,
    provider: "deezer",
    providerId: "deezer-rel-102",
    title: "Plan Edition 2",
    payload: { provider: "deezer", libraryId: testLibraryId, releaseMbid: "budget-rel-2", acquisitionPlanId: plan2 },
    notify: false,
  });

  // First, prove plan invalidation between planNextPage and commitPlannedClaim skips the stale verdict.
  const firstPlan = DownloadWaitQueue.planNextPage();
  assert.equal(firstPlan.winner?.wait.id, wait1.id);
  db.prepare("UPDATE AcquisitionPlans SET state = 'stale' WHERE id = ?").run(plan1);
  assert.equal(DownloadWaitQueue.commitPlannedClaim(firstPlan.winner!), null, "invalidated plan must not commit");
  assert.equal(DownloadWaitQueue.get(wait1.id)?.command_id, null);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n, 0);

  // Restore plan1 and admit both plans through processQueue in order.
  db.prepare("UPDATE AcquisitionPlans SET state = 'current' WHERE id = ?").run(plan1);
  const processor = new DownloadProcessor();
  (processor as any).suspended = false;
  (processor as any).isPaused = false;
  (processor as any).probeDeezerQueueAuth = async () => {};
  const dispatchedPlanIds: number[] = [];
  (processor as any).dispatchDownloadPhase = async (job: { id: number; payload: { provider?: string; acquisitionPlanId?: number } }) => {
    dispatchedPlanIds.push(Number(job.payload?.acquisitionPlanId));
    (processor as any).activeDownloads.set(job.id, {
      provider: String(job.payload?.provider || "tidal"),
      type: "album",
      providerId: `job-${job.id}`,
      workerId: "test-worker",
      abortController: new AbortController(),
      cancelRequested: false,
    });
  };

  await processor.processQueue(true);
  assert.deepEqual(dispatchedPlanIds, [plan1, plan2], "real plan_id rows must admit in queue order");
  const claimed = db.prepare("SELECT id, command_id FROM DownloadQueue WHERE command_id IS NOT NULL ORDER BY queue_order ASC").all() as Array<{ id: number; command_id: number }>;
  assert.deepEqual(claimed.map((r) => r.id), [wait1.id, wait2.id]);
  const cmds = db.prepare("SELECT id FROM commands WHERE name LIKE 'Download%'").all() as Array<{ id: number }>;
  assert.equal(cmds.length, 2, "exactly one command per claimed plan wait row");
});
