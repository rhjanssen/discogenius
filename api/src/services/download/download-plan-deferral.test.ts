import assert from "node:assert/strict";
import { after, test } from "node:test";
import { prepareActiveSchemaEnv, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("download-plan-deferral");
const dbModule = await import("../../database.js");
dbModule.initDatabase();
const { db } = dbModule;
const { DownloadProcessor } = await import("./download-processor.js");
const { CommandQueueManager } = await import("../commands/command-queue-manager.js");
const { AcquisitionPlanInUseError } = await import("../music/acquisition-plan-ownership.js");
const { RefreshAlbumService } = await import("../music/refresh-album-service.js");

after(() => closeActiveSchemaDb(dbModule, tempDir));

const OWN_PLAN = 8;
const OTHER_PLAN = 7;

function queueAlbum(id: number, planId: number, queueOrder: number): void {
  db.prepare(`INSERT INTO commands (id, name, payload, status, queue_order) VALUES (?, 'DownloadAlbum', ?, 'queued', ?)`).run(
    id,
    JSON.stringify({ provider: "deezer", providerId: `album-${id}`, type: "album", title: "Tutti Frutti",
      artist: "Little Richard", acquisitionPlanId: planId }),
    queueOrder,
  );
}

function processorBlockedBy(planId: number) {
  const processor = new DownloadProcessor() as any;
  processor.scheduleNext = () => {};
  processor.ensureMetadataReady = async () => { throw new AcquisitionPlanInUseError(planId); };
  return processor;
}

function row(id: number) {
  return db.prepare("SELECT status, attempt, attempts, error, blocked_reason, retry_after, queue_order FROM commands WHERE id = ?").get(id) as {
    status: string; attempt: number; attempts: number; error: string | null;
    blocked_reason: string | null; retry_after: string | null; queue_order: number;
  };
}

test("a DownloadAlbum blocked by another download's plan is deferred, keeps its place and spends no attempt", async () => {
  queueAlbum(46644, OWN_PLAN, 10);
  db.prepare(`INSERT INTO commands (id, name, payload, status) VALUES (46643, 'DownloadAlbum', ?, 'started')`)
    .run(JSON.stringify({ provider: "deezer", providerId: "sibling", type: "album", acquisitionPlanId: OTHER_PLAN }));
  const processor = processorBlockedBy(OTHER_PLAN);

  for (let turn = 0; turn < 2; turn++) {
    db.prepare("UPDATE commands SET retry_after = NULL WHERE id = 46644").run();
    await processor.dispatchDownloadPhase(CommandQueueManager.get(46644)!);
    const deferred = row(46644);
    assert.equal(deferred.status, "queued");
    assert.equal(deferred.attempt, 0);
    assert.equal(deferred.attempts, 0);
    assert.equal(deferred.error, null);
    assert.match(deferred.blocked_reason ?? "", /Acquisition plan 7 is owned by a download or import/);
    assert.ok(Date.parse(deferred.retry_after!) > Date.now() + 50_000);
    assert.equal(deferred.queue_order, 10);
  }
  assert.equal(CommandQueueManager.claimForExecution(46644, "too-early", 60_000), null);
  if (processor.progressFlushTimer) clearInterval(processor.progressFlushTimer);
});

test("a DownloadAlbum blocked by its own plan still fails instead of waiting on itself", async () => {
  queueAlbum(46648, OWN_PLAN, 30);
  const processor = processorBlockedBy(OWN_PLAN);
  await processor.dispatchDownloadPhase(CommandQueueManager.get(46648)!);
  const failed = row(46648);
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /Acquisition plan 8/);
  if (processor.progressFlushTimer) clearInterval(processor.progressFlushTimer);
});

test("a plan-backed DownloadAlbum does not refresh album metadata that would replan its own plan", async () => {
  queueAlbum(46817, OWN_PLAN, 40);
  const processor = new DownloadProcessor() as any;
  processor.scheduleNext = () => {};
  const refreshed: string[] = [];
  const originalRefresh = RefreshAlbumService.refreshMetadata;
  // Production refresh resolves identity, which invalidates every plan on the
  // release, including the one this download owns.
  RefreshAlbumService.refreshMetadata = async (albumId: string) => {
    refreshed.push(albumId);
    throw new AcquisitionPlanInUseError(OWN_PLAN);
  };
  let reachedDownloadMetadata = false;
  processor.resolveDownloadMetadata = () => {
    reachedDownloadMetadata = true;
    throw new Error("stop after metadata preparation");
  };
  try {
    await processor.dispatchDownloadPhase(CommandQueueManager.get(46817)!);
  } finally {
    RefreshAlbumService.refreshMetadata = originalRefresh;
    if (processor.progressFlushTimer) clearInterval(processor.progressFlushTimer);
  }
  assert.deepEqual(refreshed, []);
  assert.equal(reachedDownloadMetadata, true);
  assert.doesNotMatch(row(46817).error ?? "", /Acquisition plan/);
});
