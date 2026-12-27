import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-wait-queue-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.wait-queue.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let waitQueueModule: typeof import("./download-wait-queue.js");
let queryModule: typeof import("./download-queue-query-service.js");
let queueModule: typeof import("../commands/command-queue-manager.js");

before(async () => {
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  waitQueueModule = await import("./download-wait-queue.js");
  queryModule = await import("./download-queue-query-service.js");
  queueModule = await import("../commands/command-queue-manager.js");
});

beforeEach(() => {
  dbModule.db.prepare("DELETE FROM DownloadQueue").run();
  dbModule.db.prepare("DELETE FROM commands").run();
  queryModule.DownloadQueueQueryService.invalidateSnapshots();
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function enqueueTrack(ref: string, title: string, position: "front" | "back" = "back") {
  return waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: ref,
    mediaKind: "track",
    commandName: queueModule.CommandNames.DownloadTrack,
    provider: "tidal",
    providerId: ref,
    title,
    artist: "Bastille",
    payload: {
      type: "track",
      provider: "tidal",
      providerId: ref,
      title,
      artist: "Bastille",
    },
    position,
  });
}

test("enqueue stores waiting items without creating commands", () => {
  const first = enqueueTrack("track-1", "Pompeii");
  const second = enqueueTrack("track-2", "Things We Lost");
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 2);
  assert.equal(waitQueueModule.DownloadWaitQueue.countUnclaimed(), 2);

  const commandCount = dbModule.db.prepare(
    "SELECT COUNT(*) AS count FROM commands WHERE name = 'DownloadTrack'",
  ).get() as { count: number };
  assert.equal(commandCount.count, 0);

  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.equal(live.total, 2);
  assert.deepEqual(live.items.map((item) => item.title), ["Pompeii", "Things We Lost"]);
  assert.equal(live.items[0]?.status, "queued");
  assert.equal(live.items[0]?.provider, "tidal");
  assert.equal(live.items[0]?.queuePosition, 1);
  assert.equal(live.items[1]?.queuePosition, 2);
});

test("duplicate refKey does not insert a second wait row", () => {
  const first = enqueueTrack("track-dup", "Pompeii");
  const second = enqueueTrack("track-dup", "Pompeii");
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 1);
});

test("queue pages preserve running-first order across claimed, unclaimed and terminal rows", () => {
  const rows = Array.from({ length: 9 }, (_, i) => enqueueTrack(`page-${i}`, `Track ${i}`));
  for (const i of [0, 2, 4, 6, 8]) {
    const claimed = waitQueueModule.DownloadWaitQueue.claim(rows[i].id)!;
    dbModule.db.prepare("UPDATE commands SET status = ? WHERE id = ?")
      .run(i === 0 ? "completed" : i === 8 ? "queued" : "started", claimed.commandId);
  }
  // Equal ranks remain stable by exact row ID within each state bucket.
  dbModule.db.prepare("UPDATE DownloadQueue SET queue_order = -1 WHERE id IN (?, ?, ?)").run(rows[2].id, rows[4].id, rows[7].id);
  const expected = [2, 4, 6, 7, 1, 3, 5, 8].map(i => `Track ${i}`);
  for (let limit = 1; limit <= 5; limit++) {
    for (let offset = 0; offset <= expected.length + 1; offset++) {
      const page = queryModule.DownloadQueueQueryService.getQueue({ limit, offset });
      assert.equal(page.total, expected.length);
      assert.deepEqual(page.items.map(item => item.title), expected.slice(offset, offset + limit), `limit ${limit}, offset ${offset}`);
      assert.equal(page.hasMore, offset + page.items.length < expected.length);
    }
  }
});

test("the same provider id can identify different media kinds without queue collisions", () => {
  const track = enqueueTrack("shared-id", "Track");
  const album = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "shared-id",
    mediaKind: "album",
    commandName: queueModule.CommandNames.DownloadAlbum,
    provider: "tidal",
    providerId: "shared-id",
    title: "Album",
    payload: { type: "album", provider: "tidal", providerId: "shared-id" },
  });
  assert.equal(track.created, true);
  assert.equal(album.created, true);
  assert.notEqual(track.id, album.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 2);
});

test("provider-native video ids are scoped by provider", () => {
  const tidal = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "12345",
    mediaKind: "video",
    commandName: queueModule.CommandNames.DownloadVideo,
    provider: "tidal",
    providerId: "12345",
    title: "TIDAL video",
    payload: { type: "video", provider: "tidal", providerId: "12345" },
  });
  const apple = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "12345",
    mediaKind: "video",
    commandName: queueModule.CommandNames.DownloadVideo,
    provider: "apple_music",
    providerId: "12345",
    title: "Apple video",
    payload: { type: "video", provider: "apple_music", providerId: "12345" },
  });
  assert.equal(tidal.created, true);
  assert.equal(apple.created, true);
  assert.notEqual(tidal.id, apple.id);
});

test("manual video download and Download Missing share one wait row for the same provider video", () => {
  const fromPage = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "64660138",
    mediaKind: "video",
    commandName: queueModule.CommandNames.DownloadVideo,
    provider: "tidal",
    providerId: "64660138",
    title: "Living",
    payload: { type: "video", provider: "tidal", providerId: "64660138" },
  });
  const fromMissing = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "recording:1:video",
    mediaKind: "video",
    commandName: queueModule.CommandNames.DownloadVideo,
    provider: "tidal",
    providerId: "64660138",
    title: "Living",
    payload: { type: "video", provider: "tidal", providerId: "64660138" },
  });
  assert.equal(fromPage.created, true);
  assert.equal(fromMissing.created, false);
  assert.equal(fromMissing.id, fromPage.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 1);
});

test("manual front insert sits before bulk waiting items", () => {
  enqueueTrack("bulk-1", "Bulk One", "back");
  enqueueTrack("bulk-2", "Bulk Two", "back");
  enqueueTrack("manual-1", "Manual Next", "front");

  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.deepEqual(live.items.map((item) => item.title), ["Manual Next", "Bulk One", "Bulk Two"]);
});

test("reorder moves a waiting item to the top like qBittorrent", () => {
  const first = enqueueTrack("r-1", "One");
  const second = enqueueTrack("r-2", "Two");
  const third = enqueueTrack("r-3", "Three");
  waitQueueModule.DownloadWaitQueue.reorder([third.id], { position: "top" });

  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.deepEqual(live.items.map((item) => item.id), [third.id, first.id, second.id]);
  assert.equal(live.items[0]?.queuePosition, 1);
});

function admitNextPage(excludeProviders: ReadonlySet<string> = new Set(), after: { id: number; queue_order: number } | null = null) {
  const plan = waitQueueModule.DownloadWaitQueue.planNextPage(excludeProviders, after);
  for (const update of plan.reasonUpdates) {
    waitQueueModule.DownloadWaitQueue.applyAdmissionReasonUpdate(update.wait, update.reason);
  }
  for (const satisfied of plan.satisfiedWaits) {
    waitQueueModule.DownloadWaitQueue.commitSatisfiedWait(satisfied);
  }
  const claimed = plan.winner ? waitQueueModule.DownloadWaitQueue.commitPlannedClaim(plan.winner) : null;
  return { claimed, nextCursor: plan.nextCursor };
}

test("failed claimed wait rows stay off the live queue page", () => {
  enqueueTrack("fail-1", "Failed Album");
  const claimed = admitNextPage().claimed;
  assert.ok(claimed);
  queueModule.CommandQueueManager.fail(claimed.commandId, "provider error");
  enqueueTrack("wait-1", "Waiting Album");

  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.deepEqual(live.items.map((item) => item.title), ["Waiting Album"]);
  assert.equal(live.total, 1);
  assert.equal(live.items[0]?.status, "queued");
});

test("Download* commands without a wait row stay off the live queue", () => {
  const queuedId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.DownloadAlbum,
    { type: "album", provider: "tidal", title: "Orphan Album" },
    "orphan-album-ref",
  );
  const failedId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.DownloadAlbum,
    { type: "album", provider: "tidal", title: "The Spirit" },
    "failed-album-ref",
  );
  queueModule.CommandQueueManager.fail(failedId, "Hybrid album import incomplete");
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 0);

  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.equal(live.total, 0);
  assert.deepEqual(live.items, []);

  const history = queryModule.DownloadQueueQueryService.getQueueHistory({ limit: 10, offset: 0 });
  assert.equal(history.items.some((item) => item.id === failedId), true);
  assert.equal(history.items.some((item) => item.id === queuedId), false);
});

test("claim creates a Download* command and leaves other wait rows unclaimed", () => {
  enqueueTrack("c-1", "First");
  enqueueTrack("c-2", "Second");
  const claimed = admitNextPage().claimed;
  assert.ok(claimed);
  assert.ok(claimed.commandId > 0);

  const command = queueModule.CommandQueueManager.get(claimed.commandId);
  assert.equal(command?.name, "DownloadTrack");
  assert.equal(command?.status, "queued");
  assert.equal(waitQueueModule.DownloadWaitQueue.countUnclaimed(), 1);

  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.equal(live.total, 2);
  assert.equal(live.items[1]?.title, "Second");
  assert.equal(live.items[1]?.status, "queued");
});

test("claim preserves an unresolved acquisition request instead of silently removing it", () => {
  const queued = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "lost-plan", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: 999999, provider: "tidal", albumId: "group", payload: { albumId: "group" },
  });
  const before = waitQueueModule.DownloadWaitQueue.get(queued.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.claim(queued.id), null);
  const retained = waitQueueModule.DownloadWaitQueue.get(queued.id)!;
  assert.equal(retained.plan_id, before!.plan_id);
  assert.deepEqual(retained.payload, { ...before!.payload, acquisitionWaitReason: "request_identity_conflict" });
  queryModule.DownloadQueueQueryService.invalidateSnapshots();
  const item = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 }).items.find(item => item.id === queued.id);
  assert.equal(item?.status, "queued");
  assert.equal(item?.error, null);
  assert.equal(item?.statusMessage, "Request identity needs attention");
  dbModule.db.prepare("UPDATE DownloadQueue SET updated_at='2020-01-01' WHERE id=?").run(queued.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.claim(queued.id), null);
  assert.equal(waitQueueModule.DownloadWaitQueue.get(queued.id)?.updated_at, "2020-01-01", "unchanged reason must not cause repeated writes");
  assert.equal((dbModule.db.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n, 0);
});

test("bounded admission reaches runnable work beyond two blocked pages without deleting intent", () => {
  for (let i = 0; i < 81; i++) {
    waitQueueModule.DownloadWaitQueue.enqueue({
      refKey: `blocked-${i}`, mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
      planId: 999999, provider: "tidal", payload: { libraryId: 4, releaseMbid: "missing" }, notify: false,
    });
  }
  const ready = enqueueTrack("ready-after-blocked", "Pompeii");
  const first = admitNextPage();
  assert.equal(first.claimed, null);
  assert.ok(first.nextCursor);
  const second = admitNextPage(new Set(), first.nextCursor);
  assert.equal(second.claimed, null);
  assert.ok(second.nextCursor);
  const third = admitNextPage(new Set(), second.nextCursor);
  assert.equal(third.claimed?.wait.id, ready.id);
  assert.equal(third.nextCursor, null);
  assert.equal(waitQueueModule.DownloadWaitQueue.countUnclaimed(), 81);
});

function enqueueProviderTrack(provider: string, ref: string) {
  return waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: ref, mediaKind: "track", commandName: queueModule.CommandNames.DownloadTrack,
    provider, providerId: ref, title: ref, artist: "Bakermat",
    payload: { type: "track", provider, providerId: ref, title: ref, artist: "Bakermat" }, notify: false,
  });
}

test("bounded admission never reads a busy provider's rows", () => {
  for (let i = 0; i < 40; i++) enqueueTrack(`busy-${i}`, `Busy ${i}`);
  const busy = new Set(["tidal"]);
  assert.deepEqual(admitNextPage(busy), { claimed: null, nextCursor: null });
  const recovered = admitNextPage();
  assert.equal(recovered.claimed?.wait.provider_id, "busy-0");
  assert.equal(waitQueueModule.DownloadWaitQueue.countUnclaimed(), 39);
});

test("a free slot claims an idle provider's first row behind thousands of a busy provider's rows", () => {
  for (let i = 0; i < 200; i++) enqueueProviderTrack("apple", `apple-${i}`);
  enqueueProviderTrack("tidal", "tidal-first");
  enqueueProviderTrack("tidal", "tidal-second");
  for (let i = 0; i < 50; i++) enqueueProviderTrack("deezer", `deezer-${i}`);
  enqueueProviderTrack("youtube", "youtube-first");

  const tidal = admitNextPage(new Set(["apple", "deezer", "youtube"]));
  assert.equal(tidal.claimed?.wait.provider_id, "tidal-first");
  const youtube = admitNextPage(new Set(["apple", "deezer", "tidal"]));
  assert.equal(youtube.claimed?.wait.provider_id, "youtube-first");
});

test("admission across free providers keeps global queue order", () => {
  enqueueProviderTrack("deezer", "deezer-later");
  const earlier = enqueueProviderTrack("tidal", "tidal-earlier");
  dbModule.db.prepare("UPDATE DownloadQueue SET queue_order = -1 WHERE id = ?").run(earlier.id);
  for (let i = 0; i < 45; i++) enqueueProviderTrack("apple", `apple-${i}`);
  assert.equal(admitNextPage().claimed?.wait.provider_id, "tidal-earlier");
  assert.equal(admitNextPage(new Set(["tidal"])).claimed?.wait.provider_id, "deezer-later");
  assert.equal(admitNextPage(new Set(["tidal", "deezer"])).claimed?.wait.provider_id, "apple-0");
});

test("admission cursor traverses equal ranks by exact row identity using the provider index", () => {
  for (let i = 0; i < 41; i++) {
    waitQueueModule.DownloadWaitQueue.enqueue({
      refKey: `equal-${i}`, mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
      planId: 999999, provider: "tidal", payload: { libraryId: 4, releaseMbid: "missing" }, notify: false,
    });
  }
  const ready = enqueueTrack("equal-ready", "Ready");
  dbModule.db.prepare("UPDATE DownloadQueue SET queue_order=0").run();
  const first = admitNextPage();
  assert.equal(first.claimed, null);
  assert.ok(first.nextCursor);
  const last = admitNextPage(new Set(), first.nextCursor);
  assert.equal(last.claimed?.wait.id, ready.id);
  const details = dbModule.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM DownloadQueue INDEXED BY idx_download_queue_provider_order
    WHERE LOWER(provider) IS ? AND command_id IS NULL AND (queue_order,id)>(?,?) ORDER BY queue_order,id LIMIT 40`)
    .all("tidal", 0, first.nextCursor.id) as Array<{ detail: string }>;
  assert.ok(details.some(row => row.detail.includes("idx_download_queue_provider_order")));
  assert.equal(details.some(row => row.detail.includes("TEMP B-TREE")), false);
});

test("removing a wait row does not require a command", () => {
  const queued = enqueueTrack("del-1", "Gone");
  const removed = waitQueueModule.DownloadWaitQueue.remove(queued.id);
  assert.equal(removed?.id, queued.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 0);
});

test("finishClaimed returns the wait-row id after the row is gone", () => {
  const queued = enqueueTrack("fin-1", "Pompeii");
  const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
  assert.ok(claimed);
  const waitId = waitQueueModule.DownloadWaitQueue.finishClaimed(claimed.commandId);
  assert.equal(waitId, queued.id);
  assert.equal(waitQueueModule.DownloadWaitQueue.getIdByCommandId(claimed.commandId), null);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 0);
});

test("completed SSE keeps the wait-row jobId after the claim is removed", async () => {
  const queued = enqueueTrack("sse-1", "Pompeii");
  const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
  assert.ok(claimed);
  const eventsModule = await import("./download-events.js");
  const seen: Array<{ jobId: number; commandId: number }> = [];
  const onCompleted = (event: { jobId: number; commandId: number }) => {
    seen.push({ jobId: event.jobId, commandId: event.commandId });
  };
  eventsModule.downloadEvents.on("completed", onCompleted);
  try {
    const waitId = waitQueueModule.DownloadWaitQueue.finishClaimed(claimed.commandId);
    eventsModule.downloadEvents.emitCompleted(claimed.commandId, {
      providerId: "sse-1",
      type: "track",
    }, waitId);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.jobId, queued.id);
    assert.equal(seen[0]?.commandId, claimed.commandId);
    assert.notEqual(seen[0]?.jobId, claimed.commandId);
  } finally {
    eventsModule.downloadEvents.off("completed", onCompleted);
  }
});

test("releaseUnstartedClaims returns a claimed-but-never-started wait row to the list", () => {
  const queued = enqueueTrack("unstarted-1", "Pompeii");
  const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
  assert.ok(claimed);
  assert.equal(queueModule.CommandQueueManager.get(claimed.commandId)?.status, "queued");

  const released = waitQueueModule.DownloadWaitQueue.releaseUnstartedClaims();
  assert.equal(released, 1);
  assert.equal(queueModule.CommandQueueManager.get(claimed.commandId), null);
  const wait = waitQueueModule.DownloadWaitQueue.get(queued.id);
  assert.equal(wait?.command_id, null);
  assert.equal(waitQueueModule.DownloadWaitQueue.countUnclaimed(), 1);
});

test("dropUnclaimedDownloadCommands removes queued Download* with no wait claim", () => {
  enqueueTrack("claimed-ref", "Claimed");
  const claimed = admitNextPage().claimed;
  assert.ok(claimed);

  const strayId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.DownloadAlbum,
    { type: "album", providerId: "stray-album", provider: "tidal" },
    "stray-album",
  );
  assert.equal(queueModule.CommandQueueManager.get(strayId)?.status, "queued");

  const dropped = waitQueueModule.DownloadWaitQueue.dropUnclaimedDownloadCommands();
  assert.equal(dropped, 1);
  assert.equal(queueModule.CommandQueueManager.get(strayId), null);
  assert.ok(queueModule.CommandQueueManager.get(claimed.commandId));
});

test("history retry by command id re-enqueues a wait row after finishClaimed", async () => {
  const queued = enqueueTrack("hist-1", "Pompeii");
  const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
  assert.ok(claimed);
  queueModule.CommandQueueManager.fail(claimed.commandId, "synthetic failure");
  waitQueueModule.DownloadWaitQueue.finishClaimed(claimed.commandId);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 0);

  const retryModule = await import("./download-queue-retry.js");
  const result = retryModule.retryDownloadQueueItem(claimed.commandId, "history");
  assert.equal(result.status, 200);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 1);
  const live = queryModule.DownloadQueueQueryService.getQueue({ limit: 10, offset: 0 });
  assert.equal(live.items[0]?.title, "Pompeii");
  assert.equal(live.items[0]?.provider, "tidal");
});

test("a retry that cannot be queued says why instead of answering not found", async () => {
  const retryModule = await import("./download-queue-retry.js");
  const failedId = Number(dbModule.db.prepare(`
    INSERT INTO commands (name, payload, status) VALUES ('DownloadAlbum', ?, 'failed')
  `).run(JSON.stringify({ type: "album", title: "No provider id" })).lastInsertRowid);

  const unqueueable = retryModule.retryDownloadQueueItem(failedId, "history");
  assert.equal(unqueueable.status, 422);
  assert.match(String(unqueueable.body.message), /missing the media type or provider ID/);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 0);

  const gone = retryModule.retryDownloadQueueItem(failedId, "queue");
  assert.equal(gone.status, 404);
  assert.match(String(gone.body.message), new RegExp(`Queue item ${failedId}`));
});

test("history items explain a stored failure instead of only echoing it", () => {
  const queued = enqueueTrack("explained-1", "Pompeii");
  const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id)!;
  const raw = "TIDAL track explained-1 is not streamable in the configured region";
  queueModule.CommandQueueManager.fail(claimed.commandId, raw);
  waitQueueModule.DownloadWaitQueue.finishClaimed(claimed.commandId);
  queryModule.DownloadQueueQueryService.invalidateSnapshots();

  const item = queryModule.DownloadQueueQueryService.getQueueHistory({ limit: 10, offset: 0 }).items
    .find((entry) => entry.id === claimed.commandId);
  assert.equal(item?.error, raw);
  assert.equal(item?.failure?.category, "unavailable");
  assert.equal(item?.failure?.summary, "Not available in your region on TIDAL");
  assert.equal(item?.failure?.detail, raw);
});

test("a failed fallback is explained in terms of the provider that failed", () => {
  const commandId = Number(dbModule.db.prepare(`
    INSERT INTO commands (name, payload, status, error, ref_id)
    VALUES ('DownloadAlbum', ?, 'failed', ?, '674064561')
  `).run(
    JSON.stringify({
      type: "album",
      provider: "deezer",
      providerId: "674064561",
      title: "Christmas",
      downloadState: { state: "failed", primaryProvider: "deezer", fallbackProvider: "apple-music" },
    }),
    "apple-music-downloader exited with code 0: Failed to get album response.",
  ).lastInsertRowid);
  queryModule.DownloadQueueQueryService.invalidateSnapshots();

  const item = queryModule.DownloadQueueQueryService.getQueueHistory({ limit: 10, offset: 0 }).items
    .find((entry) => entry.id === commandId);
  assert.equal(item?.failure?.summary, "Apple Music didn't return this album");
});

test("recoverOrphanClaims drops wait rows whose command already failed", () => {
  enqueueTrack("fail-orphan", "Stuck Album");
  const claimed = admitNextPage().claimed;
  assert.ok(claimed);
  queueModule.CommandQueueManager.fail(claimed.commandId, "import failed");
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 1);
  const dropped = waitQueueModule.DownloadWaitQueue.recoverOrphanClaims();
  assert.equal(dropped, 1);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 0);
});

test("dropUnclaimedDownloadCommands preserves a durable import handoff after its wait claim is gone", () => {
  const handoffId = queueModule.CommandQueueManager.push(
    queueModule.CommandNames.DownloadAlbum,
    { type: "album", providerId: "ready-album", provider: "tidal", downloadImportHandoff: { importPayload: { type: "album" } } } as any,
    "ready-album",
  );
  assert.equal(waitQueueModule.DownloadWaitQueue.dropUnclaimedDownloadCommands(), 0);
  assert.ok(queueModule.CommandQueueManager.get(handoffId));
});

test("history retry cannot target an unrelated queue row with the same numeric ID", async () => {
  const original = enqueueTrack("history-target", "History target");
  const claimed = waitQueueModule.DownloadWaitQueue.claim(original.id)!;
  queueModule.CommandQueueManager.fail(claimed.commandId, "download failed");
  waitQueueModule.DownloadWaitQueue.finishClaimed(claimed.commandId);
  const unrelated = enqueueTrack("unrelated", "Unrelated queued track");
  dbModule.db.prepare("UPDATE DownloadQueue SET id = ? WHERE id = ?").run(claimed.commandId, unrelated.id);
  const retryModule = await import("./download-queue-retry.js");
  const result = retryModule.retryDownloadQueueItem(claimed.commandId, "history");
  assert.equal(result.status, 200);
  assert.equal(waitQueueModule.DownloadWaitQueue.count(), 2);
  assert.equal(waitQueueModule.DownloadWaitQueue.get(claimed.commandId)?.provider_id, "unrelated");
  assert.equal(waitQueueModule.DownloadWaitQueue.get(claimed.commandId)?.command_id, null);
  assert.equal(result.body.sourceJobId, claimed.commandId);
});


test("unclaimed waiting projection cannot advertise a previous attempt as downloading",()=>{
  const result=enqueueTrack("stale-progress","Saved attempt");
  const downloadState={state:"downloading",statusMessage:"Downloading track 6/15",currentTrack:"Old active track",currentProviderTrackId:"six",trackStatus:"downloading",trackProgress:42,speed:"1 MB/s",eta:"30s",currentFileNum:6,totalFiles:15,progress:40,
    tracks:[{providerTrackId:"one",title:"Saved track",status:"completed"},{providerTrackId:"six",title:"Old active track",status:"downloading"}]};
  dbModule.db.prepare("UPDATE DownloadQueue SET payload=? WHERE id=?").run(JSON.stringify({provider:"tidal",providerId:"stale-progress",downloadState}),result.id);
  queryModule.DownloadQueueQueryService.invalidateSnapshots();
  const item=queryModule.DownloadQueueQueryService.getQueue({limit:10,offset:0}).items[0];
  assert.equal(item.status,"queued");assert.equal(item.state,"queued");assert.equal(item.statusMessage,undefined);
  assert.equal(item.currentTrack,undefined);assert.equal(item.currentProviderTrackId,undefined);assert.equal(item.trackStatus,null);
  assert.equal(item.speed,undefined);assert.equal(item.eta,undefined);
  assert.equal(item.tracks?.[0]?.status,"completed");assert.equal(item.tracks?.[1]?.status,"queued");
  const stored=JSON.parse((dbModule.db.prepare("SELECT payload FROM DownloadQueue WHERE id=?").get(result.id) as {payload:string}).payload);
  assert.deepEqual(stored.downloadState,downloadState,"projection must not erase durable recovery evidence");
});


test("a claimed started attempt still projects its current live track and message",()=>{
  const wait=enqueueTrack("live-progress","Live attempt");const claim=waitQueueModule.DownloadWaitQueue.claim(wait.id);assert.ok(claim);
  const row=dbModule.db.prepare("SELECT payload FROM commands WHERE id=?").get(claim.commandId) as {payload:string};
  const payload={...JSON.parse(row.payload),downloadState:{state:"downloading",statusMessage:"Downloading current track",currentTrack:"Live track",currentProviderTrackId:"live-progress",trackStatus:"downloading",speed:"1 MB/s"}};
  dbModule.db.prepare("UPDATE commands SET status='started',payload=? WHERE id=?").run(JSON.stringify(payload),claim.commandId);
  queryModule.DownloadQueueQueryService.invalidateSnapshots();const item=queryModule.DownloadQueueQueryService.getQueue({limit:10,offset:0}).items[0];
  assert.equal(item.status,"started");assert.equal(item.state,"downloading");assert.equal(item.statusMessage,"Downloading current track");assert.equal(item.currentTrack,"Live track");assert.equal(item.speed,"1 MB/s");
});

test("prune clears only waiting rows and keeps claimed downloads", () => {
  const insert = dbModule.db.prepare(`
    INSERT INTO DownloadQueue (ref_key, media_kind, command_name, provider, provider_id, slot, payload, queue_order, command_id)
    VALUES (?, ?, 'DownloadAlbum', 'tidal', ?, 'stereo', '{}', ?, ?)
  `);
  insert.run("a1", "album", "p1", 1, null);
  insert.run("a2", "album", "p2", 2, 999);
  insert.run("t1", "track", "p3", 3, null);
  const q = waitQueueModule.DownloadWaitQueue;
  assert.equal(q.pruneUnclaimed({ mediaKind: "album", dryRun: true }), 1);
  assert.equal(q.count(), 3);
  assert.equal(q.pruneUnclaimed({ mediaKind: "album" }), 1);
  assert.equal(q.pruneUnclaimed(), 1);
  assert.equal(q.count(), 1);
  assert.equal(q.get(q.getIdByCommandId(999)!)!.command_id, 999);
});

test("stereo want is never filled by a spatial offer at enqueue (#76)", () => {
  assert.throws(() => {
    waitQueueModule.DownloadWaitQueue.enqueue({
      refKey: "stereo-spatial-quality",
      mediaKind: "track",
      commandName: "DownloadTrack",
      provider: "apple-music",
      providerId: "am-track-1",
      slot: "stereo",
      quality: "DOLBY_ATMOS",
      payload: { provider: "apple-music", providerId: "am-track-1", slot: "stereo", quality: "DOLBY_ATMOS" },
    });
  }, /Stereo want cannot be filled by a spatial offer/);

  assert.throws(() => {
    waitQueueModule.DownloadWaitQueue.enqueue({
      refKey: "stereo-spatial-offer",
      mediaKind: "album",
      commandName: "DownloadAlbum",
      provider: "apple-music",
      providerId: "am-album-1",
      slot: "stereo",
      quality: "LOSSLESS",
      payload: {
        provider: "apple-music",
        providerId: "am-album-1",
        slot: "stereo",
        trackOffers: [{ provider: "apple-music", providerTrackId: "am-t1", quality: "DOLBY_ATMOS" }],
      },
    });
  }, /Stereo want cannot be filled by a spatial offer/);

  const spatialRow = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "spatial-spatial-ok",
    mediaKind: "track",
    commandName: "DownloadTrack",
    provider: "apple-music",
    providerId: "am-track-atmos",
    slot: "spatial",
    quality: "DOLBY_ATMOS",
    payload: { provider: "apple-music", providerId: "am-track-atmos", slot: "spatial", quality: "DOLBY_ATMOS" },
  });
  assert.equal(waitQueueModule.DownloadWaitQueue.get(spatialRow.id)?.slot, "spatial");

  const stereoRow = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "stereo-stereo-ok",
    mediaKind: "track",
    commandName: "DownloadTrack",
    provider: "tidal",
    providerId: "tidal-track-1",
    slot: "stereo",
    quality: "LOSSLESS",
    payload: { provider: "tidal", providerId: "tidal-track-1", slot: "stereo", quality: "LOSSLESS" },
  });
  assert.equal(waitQueueModule.DownloadWaitQueue.get(stereoRow.id)?.slot, "stereo");
});


test("a missing download is queued ahead of waiting upgrades", () => {
  const enqueue = (ref: string, reason?: "upgrade") => waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: ref,
    mediaKind: "track",
    commandName: queueModule.CommandNames.DownloadTrack,
    provider: "tidal",
    providerId: ref,
    title: ref,
    artist: "Bastille",
    payload: { type: "track", provider: "tidal", providerId: ref, title: ref, artist: "Bastille", ...(reason ? { reason } : {}) },
  });
  enqueue("missing-1");
  enqueue("upgrade-1", "upgrade");
  enqueue("upgrade-2", "upgrade");
  enqueue("missing-2");
  enqueue("upgrade-3", "upgrade");

  const order = dbModule.db.prepare("SELECT ref_key FROM DownloadQueue ORDER BY queue_order, id").all() as Array<{ ref_key: string }>;
  assert.deepEqual(order.map((row) => row.ref_key), ["missing-1", "missing-2", "upgrade-1", "upgrade-2", "upgrade-3"]);
  const claimed = admitNextPage().claimed;
  assert.equal(claimed?.wait.ref_key, "missing-1");
});

test("hundreds of missing downloads stay ahead of waiting upgrades in FIFO order (#163)", () => {
  const enqueue = (ref: string, options: { reason?: "upgrade"; position?: "front" | "back" } = {}) =>
    waitQueueModule.DownloadWaitQueue.enqueue({
      refKey: ref,
      mediaKind: "track",
      commandName: queueModule.CommandNames.DownloadTrack,
      provider: "tidal",
      providerId: ref,
      title: ref,
      artist: "Bastille",
      position: options.position,
      notify: false,
      payload: {
        type: "track",
        provider: "tidal",
        providerId: ref,
        title: ref,
        artist: "Bastille",
        ...(options.reason ? { reason: options.reason } : {}),
      },
    });

  enqueue("upgrade-1", { reason: "upgrade" });
  enqueue("upgrade-2", { reason: "upgrade" });
  enqueue("upgrade-3", { reason: "upgrade" });

  const missing = Array.from({ length: 200 }, (_, index) => `missing-${index}`);
  for (const ref of missing) enqueue(ref);

  const order = (dbModule.db.prepare(
    "SELECT ref_key FROM DownloadQueue WHERE command_id IS NULL ORDER BY queue_order ASC, id ASC",
  ).all() as Array<{ ref_key: string }>).map((row) => row.ref_key);
  assert.deepEqual(order, [...missing, "upgrade-1", "upgrade-2", "upgrade-3"]);

  const claimed = admitNextPage().claimed;
  assert.equal(claimed?.wait.ref_key, "missing-0");
});

test("missing rank shift leaves claimed rows untouched and preserves front enqueue and manual reorder (#163)", () => {
  const enqueue = (ref: string, options: { reason?: "upgrade"; position?: "front" | "back" } = {}) =>
    waitQueueModule.DownloadWaitQueue.enqueue({
      refKey: ref,
      mediaKind: "track",
      commandName: queueModule.CommandNames.DownloadTrack,
      provider: "tidal",
      providerId: ref,
      title: ref,
      artist: "Bastille",
      position: options.position,
      notify: false,
      payload: {
        type: "track",
        provider: "tidal",
        providerId: ref,
        title: ref,
        artist: "Bastille",
        ...(options.reason ? { reason: options.reason } : {}),
      },
    });

  const claimedUpgrade = enqueue("claimed-upgrade", { reason: "upgrade" });
  const claimResult = waitQueueModule.DownloadWaitQueue.claim(claimedUpgrade.id);
  assert.ok(claimResult);
  const claimedOrderBefore = waitQueueModule.DownloadWaitQueue.get(claimedUpgrade.id)!.queue_order;

  enqueue("upgrade-1", { reason: "upgrade" });
  enqueue("upgrade-2", { reason: "upgrade" });

  // Exceed one shift window (1024 steps) to verify repeated shifts keep order intact.
  const missingIds: number[] = [];
  const missingRefs: string[] = [];
  for (let i = 0; i < 1050; i++) {
    const ref = `missing-${i}`;
    missingRefs.push(ref);
    missingIds.push(enqueue(ref).id);
  }

  enqueue("upgrade-3", { reason: "upgrade" });
  enqueue("manual-front", { position: "front" });
  waitQueueModule.DownloadWaitQueue.reorder([missingIds[1049]], { position: "top" });

  const claimedAfter = waitQueueModule.DownloadWaitQueue.get(claimedUpgrade.id)!;
  assert.equal(claimedAfter.command_id, claimResult.commandId);
  assert.equal(claimedAfter.queue_order, claimedOrderBefore);

  const unclaimedOrder = (dbModule.db.prepare(
    "SELECT ref_key FROM DownloadQueue WHERE command_id IS NULL ORDER BY queue_order ASC, id ASC",
  ).all() as Array<{ ref_key: string }>).map((row) => row.ref_key);
  assert.deepEqual(unclaimedOrder, [
    "missing-1049",
    "manual-front",
    ...missingRefs.slice(0, 1049),
    "upgrade-1",
    "upgrade-2",
    "upgrade-3",
  ]);
});

test("retrying a failed history job strips transient failure state and preserves canonical identity", async () => {
  const { retryDownloadQueueItem } = await import("./download-queue-retry.js");
  const { CommandTrigger } = await import("../commands/command-trigger.js");
  const { downloadProcessor } = await import("./download-processor.js");
  const originalProcessQueue = downloadProcessor.processQueue;
  downloadProcessor.processQueue = async () => {};

  try {
    const failedJobId = queueModule.CommandQueueManager.push(
      queueModule.CommandNames.DownloadAlbum,
      {
        type: "album",
        provider: "deezer",
        providerId: "dz-album-123",
        releaseGroupMbid: "rg-retry-test",
        slot: "stereo",
        acquisitionPlanId: 999999,
        trackIds: [101, 102],
        title: "Retry Album",
        artist: "Bastille",
        downloadState: { state: "failed", message: "stale error" },
        downloadImportHandoff: { stagedDir: "/tmp/old" },
        authHold: { reason: "expired" },
        failedProvider: "deezer",
        progress: 42,
        currentTrack: "Old Track",
      } as any,
      "rg-retry-test:stereo",
    );
    queueModule.CommandQueueManager.fail(failedJobId, "transient network failure");

    const result = retryDownloadQueueItem(failedJobId, "history");
    assert.equal(result.status, 200);
    const queuedId = Number(result.body.jobId);
    const waitRow = waitQueueModule.DownloadWaitQueue.get(queuedId);
    assert.ok(waitRow);
    assert.equal(waitRow.ref_key, "rg-retry-test:stereo");
    assert.equal(waitRow.provider, "deezer");
    assert.equal(waitRow.plan_id, null, "non-existent AcquisitionPlans ID must be cleared instead of tripping FK");
    assert.deepEqual(waitRow.track_ids, [101, 102]);
    assert.equal(waitRow.trigger, CommandTrigger.Manual);

    const parsedPayload = waitRow.payload as Record<string, unknown>;
    assert.equal(parsedPayload.downloadState, undefined);
    assert.equal(parsedPayload.downloadImportHandoff, undefined);
    assert.equal(parsedPayload.authHold, undefined);
    assert.equal(parsedPayload.failedProvider, undefined);
    assert.equal(parsedPayload.progress, undefined);
    assert.equal(parsedPayload.currentTrack, undefined);
    assert.equal(parsedPayload.url, "https://www.deezer.com/album/dz-album-123");
  } finally {
    downloadProcessor.processQueue = originalProcessQueue;
  }
});

test("obsolete edition_unmonitored and offer_superseded waits are retired while monitored waits stay visible and claimed rows stay untouched", () => {
  const { db } = dbModule;
  const libraryId = Number((db.prepare("SELECT MIN(id) AS id FROM Libraries").get() as { id: number }).id);
  db.exec(`
    INSERT OR IGNORE INTO ArtistMetadata(id, mbid, name) VALUES (900, 'obs-artist', 'Obs Artist');
    INSERT OR IGNORE INTO Albums(id, mbid, artist_mbid, title) VALUES (900, 'obs-rg', 'obs-artist', 'Obs Group');
    INSERT OR IGNORE INTO AlbumEditions(id, mbid, release_group_mbid, artist_mbid, title) VALUES
      (901, 'obs-unmon', 'obs-rg', 'obs-artist', 'Unmonitored'),
      (902, 'obs-super', 'obs-rg', 'obs-artist', 'Superseded'),
      (903, 'obs-stale', 'obs-rg', 'obs-artist', 'Stale'),
      (904, 'obs-unavail', 'obs-rg', 'obs-artist', 'Unavailable'),
      (905, 'obs-claimed', 'obs-rg', 'obs-artist', 'Claimed');
  `);
  const insertPlan = (editionId: number, provider: string, key: string, state: string) => Number(db.prepare(`
    INSERT INTO AcquisitionPlans(library_id, edition_id, provider, composition, download_mode, state, plan_key, planner_version, policy_hash, computed_at)
    VALUES (?, ?, ?, 'single_source', 'album', ?, ?, 1, 'policy', CURRENT_TIMESTAMP)
  `).run(libraryId, editionId, provider, state, key).lastInsertRowid);

  const unmonPlan = insertPlan(901, "tidal", "obs-unmon-key", "current");
  const superOldPlan = insertPlan(902, "tidal", "obs-super-old", "stale");
  insertPlan(902, "deezer", "obs-super-new", "current");
  const stalePlan = insertPlan(903, "tidal", "obs-stale-key", "stale");
  const unavailPlan = insertPlan(904, "tidal", "obs-unavail-key", "unavailable");
  const claimedPlan = insertPlan(905, "tidal", "obs-claimed-key", "current");

  // Only keep 902, 903, 904 monitored; 901 and 905 are unmonitored.
  const insertMonitor = db.prepare(`
    INSERT INTO LibraryEditions(library_id, edition_id, selection_mode, curation_version, preferred_plan_key)
    VALUES (?, ?, 'auto', 1, ?)
  `);
  insertMonitor.run(libraryId, 902, "obs-super-new");
  insertMonitor.run(libraryId, 903, "obs-stale-key");
  insertMonitor.run(libraryId, 904, "obs-unavail-key");

  const unmonWait = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "obs-unmon", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: unmonPlan, provider: "tidal", albumId: "obs-rg", payload: { libraryId, releaseMbid: "obs-unmon" },
  });
  const superWait = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "obs-super", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: superOldPlan, provider: "tidal", albumId: "obs-rg", payload: { libraryId, releaseMbid: "obs-super" },
  });
  const staleWait = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "obs-stale", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: stalePlan, provider: "tidal", albumId: "obs-rg", payload: { libraryId, releaseMbid: "obs-stale" },
  });
  const unavailWait = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "obs-unavail", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: unavailPlan, provider: "tidal", albumId: "obs-rg", payload: { libraryId, releaseMbid: "obs-unavail" },
  });
  const claimedWait = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "obs-claimed", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: claimedPlan, provider: "tidal", albumId: "obs-rg", payload: { libraryId, releaseMbid: "obs-claimed" },
  });
  const claimedCmdId = queueModule.CommandQueueManager.push(queueModule.CommandNames.DownloadAlbum, { provider: "tidal", type: "album" }, "obs-claimed");
  db.prepare("UPDATE DownloadQueue SET command_id = ? WHERE id = ?").run(claimedCmdId, claimedWait.id);

  const plan = waitQueueModule.DownloadWaitQueue.planNextPage();
  assert.deepEqual(
    plan.obsoleteWaits.map((item) => [item.wait.id, item.reason]),
    [[unmonWait.id, "edition_unmonitored"], [superWait.id, "offer_superseded"]],
  );
  assert.deepEqual(
    plan.reasonUpdates.map((item) => [item.wait.id, item.reason]),
    [[staleWait.id, "offer_refresh_required"], [unavailWait.id, "offer_unavailable"]],
  );

  for (const obsolete of plan.obsoleteWaits) {
    assert.equal(waitQueueModule.DownloadWaitQueue.retireObsoleteWait(obsolete.wait), true);
  }
  assert.equal(waitQueueModule.DownloadWaitQueue.get(unmonWait.id), null, "edition_unmonitored wait retired");
  assert.equal(waitQueueModule.DownloadWaitQueue.get(superWait.id), null, "offer_superseded wait retired");
  assert.ok(waitQueueModule.DownloadWaitQueue.get(staleWait.id), "offer_refresh_required stays visible");
  assert.ok(waitQueueModule.DownloadWaitQueue.get(unavailWait.id), "offer_unavailable stays visible");

  // Claimed rows must never be retired even if the edition is unmonitored.
  const fakeClaimedObsolete = waitQueueModule.DownloadWaitQueue.get(claimedWait.id)!;
  assert.equal(waitQueueModule.DownloadWaitQueue.retireObsoleteWait(fakeClaimedObsolete), false);
  assert.ok(waitQueueModule.DownloadWaitQueue.get(claimedWait.id), "claimed wait stays untouched");

  // Direct claim() on an obsolete row also retires it cleanly.
  const directUnmon = waitQueueModule.DownloadWaitQueue.enqueue({
    refKey: "obs-unmon-direct", mediaKind: "album", commandName: queueModule.CommandNames.DownloadAlbum,
    planId: unmonPlan, provider: "tidal", albumId: "obs-rg", payload: { libraryId, releaseMbid: "obs-unmon" },
  });
  assert.equal(waitQueueModule.DownloadWaitQueue.claim(directUnmon.id), null);
  assert.equal(waitQueueModule.DownloadWaitQueue.get(directUnmon.id), null, "direct claim retires edition_unmonitored");

  // Clean up test rows so foreign keys stay clean for subsequent tests.
  db.prepare("DELETE FROM DownloadQueue").run();
  db.prepare("DELETE FROM commands WHERE id = ?").run(claimedCmdId);
  db.prepare("DELETE FROM LibraryEditions WHERE edition_id IN (901,902,903,904,905)").run();
  db.prepare("DELETE FROM AcquisitionPlans WHERE edition_id IN (901,902,903,904,905)").run();
  db.prepare("DELETE FROM AlbumEditions WHERE id IN (901,902,903,904,905)").run();
  db.prepare("DELETE FROM Albums WHERE id = 900").run();
  db.prepare("DELETE FROM ArtistMetadata WHERE id = 900").run();
});

