import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-route-split-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.route-split.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../database.js");
let queueModule: typeof import("../services/commands/command-queue-manager.js");
let historyEventsModule: typeof import("../services/commands/history-events.js");
let tasksRouter: typeof import("./v1/queue.js").default;
let activityRouter: typeof import("./v1/history.js").default;
let statusRouter: typeof import("./status.js").default;
let downloadProcessorModule: typeof import("../services/download/download-processor.js");
let waitQueueModule: typeof import("../services/download/download-wait-queue.js");

before(async () => {
    dbModule = await import("../database.js");
    queueModule = await import("../services/commands/command-queue-manager.js");
    historyEventsModule = await import("../services/commands/history-events.js");
    downloadProcessorModule = await import("../services/download/download-processor.js");
    waitQueueModule = await import("../services/download/download-wait-queue.js");
    tasksRouter = (await import("./v1/queue.js")).default;
    activityRouter = (await import("./v1/history.js")).default;
    statusRouter = (await import("./status.js")).default;
    dbModule.initDatabase();
});

beforeEach(() => {
    dbModule.db.prepare("DELETE FROM commands").run();
    dbModule.db.prepare("DELETE FROM DownloadQueue").run();
    dbModule.db.prepare("DELETE FROM history_events").run();
});

after(() => {
    dbModule.closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

type MockResponse = {
    statusCode: number;
    body: unknown;
    status: (code: number) => MockResponse;
    json: (payload: unknown) => MockResponse;
};

function createMockResponse(): MockResponse {
    return {
        statusCode: 200,
        body: undefined,
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(payload: unknown) {
            this.body = payload;
            return this;
        },
    };
}

function getGetHandler(router: any, pathName: string): (req: any, res: any) => void {
    const layer = router.stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.get);
    assert.ok(layer, `Expected GET handler for path ${pathName}`);
    return layer.route.stack[0].handle;
}

function getRouteHandler(router: any, method: string, pathName: string): (req: any, res: any) => Promise<void> {
    const layer = router.stack.find((entry: any) => entry.route?.path === pathName && entry.route?.methods?.[method]);
    assert.ok(layer, `Expected ${method.toUpperCase()} handler for path ${pathName}`);
    return layer.route.stack[0].handle;
}

test("queue reorder accepts the frontend jobIds contract and changes effective execution order", async () => {
    const enqueueTrack = (ref: string) => waitQueueModule.DownloadWaitQueue.enqueue({
        refKey: ref,
        mediaKind: "track",
        commandName: queueModule.CommandNames.DownloadTrack,
        provider: "tidal",
        providerId: ref,
        payload: { providerId: ref, type: "track" },
        position: "back",
    });
    const first = enqueueTrack("route-first");
    const second = enqueueTrack("route-second");

    const handler = getRouteHandler(tasksRouter as any, "post", "/reorder");
    const response = createMockResponse();
    await handler({ body: { jobIds: [first.id], afterJobId: second.id } }, response);

    assert.equal(response.statusCode, 200);
    const ordered = dbModule.db.prepare(`
        SELECT id FROM DownloadQueue ORDER BY queue_order ASC, id ASC
    `).all() as Array<{ id: number }>;
    assert.deepEqual(ordered.map((row) => row.id), [second.id, first.id]);
});

test("deleting a started download asks the worker to cancel it without pausing the queue", async () => {
    const queued = waitQueueModule.DownloadWaitQueue.enqueue({
        refKey: "active-delete",
        mediaKind: "track",
        commandName: queueModule.CommandNames.DownloadTrack,
        provider: "tidal",
        providerId: "active-delete",
        payload: { providerId: "active-delete", type: "track" },
    });
    const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
    assert.ok(claimed);
    queueModule.CommandQueueManager.markProcessing(claimed.commandId);
    dbModule.db.prepare("UPDATE commands SET worker_id = ? WHERE id = ?")
        .run("download-attempt-token", claimed.commandId);

    const processor = downloadProcessorModule.downloadProcessor;
    const originalCancelJob = processor.cancelJob;
    const originalPause = processor.pause;
    const cancelledIds: number[] = [];
    processor.cancelJob = async (id: number) => {
        cancelledIds.push(id);
        queueModule.CommandQueueManager.cancel(id);
    };
    processor.pause = async () => {
        throw new Error("delete must not pause the whole queue");
    };

    try {
        const handler = getRouteHandler(tasksRouter as any, "delete", "/:id");
        const response = createMockResponse();
        await handler({ params: { id: String(queued.id) } }, response);

        assert.equal(response.statusCode, 200);
        assert.deepEqual(cancelledIds, [claimed.commandId]);
        assert.equal(queueModule.CommandQueueManager.get(claimed.commandId)?.status, "cancelled");
        assert.equal(waitQueueModule.DownloadWaitQueue.get(queued.id), null);
    } finally {
        processor.cancelJob = originalCancelJob;
        processor.pause = originalPause;
    }
});

test("deleting an unstarted download removes its wait row and unowned command", async () => {
    const queued = waitQueueModule.DownloadWaitQueue.enqueue({
        refKey: "queued-delete",
        mediaKind: "track",
        commandName: queueModule.CommandNames.DownloadTrack,
        provider: "tidal",
        providerId: "queued-delete",
        payload: { providerId: "queued-delete", type: "track" },
    });
    const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
    assert.ok(claimed);

    const handler = getRouteHandler(tasksRouter as any, "delete", "/:id");
    const response = createMockResponse();
    await handler({ params: { id: String(queued.id) } }, response);

    assert.equal(response.statusCode, 200);
    assert.equal(queueModule.CommandQueueManager.get(claimed.commandId), null);
    assert.equal(waitQueueModule.DownloadWaitQueue.get(queued.id), null);
});

test("deleting a started download returns 503 and keeps its wait row if cancelJob fails during recovery", async () => {
    const queued = waitQueueModule.DownloadWaitQueue.enqueue({
        refKey: "recovery-delete-503",
        mediaKind: "track",
        commandName: queueModule.CommandNames.DownloadTrack,
        provider: "tidal",
        providerId: "recovery-delete-503",
        payload: { providerId: "recovery-delete-503", type: "track" },
    });
    const claimed = waitQueueModule.DownloadWaitQueue.claim(queued.id);
    assert.ok(claimed);
    queueModule.CommandQueueManager.markProcessing(claimed.commandId);
    dbModule.db.prepare("UPDATE commands SET worker_id = ? WHERE id = ?")
        .run("download-attempt-recovery", claimed.commandId);

    const processor = downloadProcessorModule.downloadProcessor;
    const originalCancelJob = processor.cancelJob;
    processor.cancelJob = async () => {
        throw Object.assign(new Error("Downloads are restarting; try again shortly"), { status: 503 });
    };

    try {
        const handler = getRouteHandler(tasksRouter as any, "delete", "/:id");
        const response = createMockResponse();
        await handler({ params: { id: String(queued.id) } }, response);

        assert.equal(response.statusCode, 503);
        assert.equal(queueModule.CommandQueueManager.get(claimed.commandId)?.status, "started");
        assert.ok(waitQueueModule.DownloadWaitQueue.get(queued.id), "wait row must remain when cancel fails");
    } finally {
        processor.cancelJob = originalCancelJob;
    }
});

test("DELETE /api/v1/command/:id cancels a download command through downloadProcessor", async () => {
    const commandRouter = (await import("./v1/command.js")).default;
    const commandId = queueModule.CommandQueueManager.push(queueModule.CommandNames.DownloadAlbum, {
        provider: "tidal",
        providerId: "stranded-import-cancel",
    });
    queueModule.CommandQueueManager.markProcessing(commandId);

    const processor = downloadProcessorModule.downloadProcessor;
    const originalCancelJob = processor.cancelJob;
    const cancelledIds: number[] = [];
    processor.cancelJob = async (id: number) => {
        cancelledIds.push(id);
        queueModule.CommandQueueManager.cancel(id);
    };

    try {
        const handler = getRouteHandler(commandRouter as any, "delete", "/:id");
        const response = createMockResponse();
        await handler({ params: { id: String(commandId) } }, response);

        assert.equal(response.statusCode, 200);
        assert.deepEqual(cancelledIds, [commandId]);
        assert.equal(queueModule.CommandQueueManager.get(commandId)?.status, "cancelled");
    } finally {
        processor.cancelJob = originalCancelJob;
    }
});

test("/api/tasks defaults to queued+started+completed+failed+cancelled and supports explicit status override", () => {
    const pendingId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "album-pending", artistName: "album-pending", workflow: "curation" }, "album-pending");
    const processingId = queueModule.CommandQueueManager.push(queueModule.CommandNames.RefreshMetadata, { target: "library" });
    const completedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});
    const failedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.RefreshMetadata, {});
    const cancelledId = queueModule.CommandQueueManager.push(queueModule.CommandNames.Housekeeping, {});

    queueModule.CommandQueueManager.markProcessing(processingId);
    queueModule.CommandQueueManager.complete(completedId);
    queueModule.CommandQueueManager.fail(failedId, "test failure");
    queueModule.CommandQueueManager.cancel(cancelledId);

    const tasksHandler = getGetHandler(tasksRouter as any, "/tasks");

    const defaultRes = createMockResponse();
    tasksHandler({ query: {} }, defaultRes);

    assert.equal(defaultRes.statusCode, 200);
    const defaultBody = defaultRes.body as { items: Array<{ id: number; status: string }>; total: number };
    assert.equal(defaultBody.total, 5);
    assert.deepEqual(
        defaultBody.items.map((item) => item.id).sort((a, b) => a - b),
        [pendingId, processingId, completedId, failedId, cancelledId].sort((a, b) => a - b),
    );
    assert.deepEqual(
        [...new Set(defaultBody.items.map((item) => item.status))].sort(),
        ["cancelled", "completed", "failed", "queued", "started"],
    );
    for (const item of defaultBody.items) {
        assert.equal(typeof (item as any).description, "string");
        assert.ok(((item as any).description as string).length > 0);
        assert.equal(typeof (item as any).startTime, "number");
    }

    const completedRes = createMockResponse();
    tasksHandler({ query: { status: "completed" } }, completedRes);

    assert.equal(completedRes.statusCode, 200);
    const completedBody = completedRes.body as { items: Array<{ id: number; status: string }>; total: number };
    assert.equal(completedBody.total, 1);
    assert.equal(completedBody.items[0]?.id, completedId);
    assert.equal(completedBody.items[0]?.status, "completed");
    assert.equal(typeof (completedBody.items[0] as any)?.description, "string");
    assert.equal(typeof (completedBody.items[0] as any)?.startTime, "number");

    const runningRes = createMockResponse();
    tasksHandler({ query: { status: "running" } }, runningRes);
    assert.equal(runningRes.statusCode, 200);
    const runningBody = runningRes.body as { items: Array<{ id: number; status: string }>; total: number };
    assert.equal(runningBody.total, 1);
    assert.equal(runningBody.items[0]?.id, processingId);
    assert.equal(runningBody.items[0]?.status, "started");
});

test("/api/tasks rejects unsupported filters", () => {
    queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "album-pending", artistName: "album-pending", workflow: "curation" }, "album-pending");

    const tasksHandler = getGetHandler(tasksRouter as any, "/tasks");

    const invalidStatusRes = createMockResponse();
    tasksHandler({ query: { status: "not-a-status" } }, invalidStatusRes);
    assert.equal(invalidStatusRes.statusCode, 400);

    const invalidCategoryRes = createMockResponse();
    tasksHandler({ query: { category: "downloads" } }, invalidCategoryRes);
    assert.equal(invalidCategoryRes.statusCode, 400);

    const invalidTypeRes = createMockResponse();
    tasksHandler({ query: { type: "DownloadTrack" } }, invalidTypeRes);
    assert.equal(invalidTypeRes.statusCode, 400);

    const categoryTypeMismatchRes = createMockResponse();
    tasksHandler({ query: { category: "scans", type: "CheckHealth" } }, categoryTypeMismatchRes);
    assert.equal(categoryTypeMismatchRes.statusCode, 400);
});

test("/api/activity defaults to completed+failed+cancelled and supports explicit status override", async () => {
    const pendingId = queueModule.CommandQueueManager.push(queueModule.CommandNames.ApplyCuration, { expectedArtists: 1 });
    const completedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});
    const failedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.RefreshMetadata, {});
    const cancelledId = queueModule.CommandQueueManager.push(queueModule.CommandNames.ConfigPrune, {});

    queueModule.CommandQueueManager.complete(completedId);
    queueModule.CommandQueueManager.fail(failedId, "test failure");
    queueModule.CommandQueueManager.cancel(cancelledId);

    const activityHandler = getGetHandler(activityRouter as any, "/activity");

    const defaultRes = createMockResponse();
    await activityHandler({ query: {} }, defaultRes);

    assert.equal(defaultRes.statusCode, 200);
    const defaultBody = defaultRes.body as { items: Array<{ id: number; status: string }>; total: number };
    assert.equal(defaultBody.total, 3);
    assert.deepEqual(
        defaultBody.items.map((item) => item.id).sort((a, b) => a - b),
        [completedId, failedId, cancelledId].sort((a, b) => a - b),
    );
    assert.deepEqual(
        [...new Set(defaultBody.items.map((item) => item.status))].sort(),
        ["cancelled", "completed", "failed"],
    );

    const pendingRes = createMockResponse();
    await activityHandler({ query: { status: "queued" } }, pendingRes);

    assert.equal(pendingRes.statusCode, 200);
    const pendingBody = pendingRes.body as { items: Array<{ id: number; status: string }>; total: number };
    assert.equal(pendingBody.total, 1);
    assert.equal(pendingBody.items[0]?.id, pendingId);
    assert.equal(pendingBody.items[0]?.status, "queued");

    const runningAliasRes = createMockResponse();
    await activityHandler({ query: { status: "running" } }, runningAliasRes);
    assert.equal(runningAliasRes.statusCode, 200);
});

test("/api/status no longer exposes deprecated /history route", () => {
    const hasHistoryRoute = (statusRouter as any).stack.some((entry: any) => entry.route?.path === "/history");
    assert.equal(hasHistoryRoute, false);
});


test("/api/activity rejects unsupported filters", async () => {
    const activityHandler = getGetHandler(activityRouter as any, "/activity");

    const invalidStatusRes = createMockResponse();
    await activityHandler({ query: { status: "not-a-status" } }, invalidStatusRes);
    assert.equal(invalidStatusRes.statusCode, 400);

    const invalidCategoryRes = createMockResponse();
    await activityHandler({ query: { category: "nope" } }, invalidCategoryRes);
    assert.equal(invalidCategoryRes.statusCode, 400);

    const invalidTypeRes = createMockResponse();
    await activityHandler({ query: { category: "scans", type: "DownloadTrack" } }, invalidTypeRes);
    assert.equal(invalidTypeRes.statusCode, 400);
});

test("/api/activity/events returns merged event log sorted newest-first with pagination metadata", async () => {
    const pendingId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "album-events", artistName: "album-events", workflow: "curation" }, "album-events");
    const failedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});
    queueModule.CommandQueueManager.fail(failedId, "health failed");

    const historyInfoId = historyEventsModule.recordHistoryEvent({
        eventType: historyEventsModule.HISTORY_EVENT_TYPES.TrackFileImported,
        sourceTitle: "Imported Track",
    });
    const historyErrorId = historyEventsModule.recordHistoryEvent({
        eventType: historyEventsModule.HISTORY_EVENT_TYPES.DownloadFailed,
        sourceTitle: "Failed Download",
    });

    dbModule.db.prepare("UPDATE commands SET created_at = ? WHERE id = ?").run("2024-01-01 10:00:00", pendingId);
    dbModule.db.prepare("UPDATE commands SET created_at = ?, started_at = ?, completed_at = ? WHERE id = ?")
        .run("2024-01-02 10:00:00", "2024-01-02 10:05:00", "2024-01-02 10:10:00", failedId);
    dbModule.db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run("2024-01-03 12:00:00", historyInfoId);
    dbModule.db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run("2024-01-04 12:00:00", historyErrorId);

    const eventsHandler = getGetHandler(activityRouter as any, "/events");

    const pageOneRes = createMockResponse();
    await eventsHandler({ query: { limit: "2", offset: "0" } }, pageOneRes);

    assert.equal(pageOneRes.statusCode, 200);
    const pageOneBody = pageOneRes.body as {
        items: Array<{
            id: string;
            time: number;
            level: string;
            component: string;
            message: string;
            source: string;
        }>;
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
    };

    assert.equal(pageOneBody.total, 4);
    assert.equal(pageOneBody.limit, 2);
    assert.equal(pageOneBody.offset, 0);
    assert.equal(pageOneBody.hasMore, true);
    assert.equal(pageOneBody.items.length, 2);
    assert.deepEqual(pageOneBody.items.map((item) => item.id), [
        `history:${historyErrorId}`,
        `history:${historyInfoId}`,
    ]);

    for (const item of pageOneBody.items) {
        assert.equal(typeof item.id, "string");
        assert.equal(typeof item.time, "number");
        assert.ok(item.time > 0);
        assert.ok(["info", "warning", "error"].includes(item.level));
        assert.equal(typeof item.component, "string");
        assert.ok(item.component.length > 0);
        assert.equal(typeof item.message, "string");
        assert.ok(item.message.length > 0);
        assert.ok(["task", "history"].includes(item.source));
    }

    const pageTwoRes = createMockResponse();
    await eventsHandler({ query: { limit: "2", offset: "2" } }, pageTwoRes);
    assert.equal(pageTwoRes.statusCode, 200);

    const pageTwoBody = pageTwoRes.body as {
        items: Array<{ id: string; source: string; level: string }>;
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
    };
    assert.equal(pageTwoBody.total, 4);
    assert.equal(pageTwoBody.limit, 2);
    assert.equal(pageTwoBody.offset, 2);
    assert.equal(pageTwoBody.hasMore, false);
    assert.deepEqual(pageTwoBody.items.map((item) => item.id), [
        `task:${failedId}`,
        `task:${pendingId}`,
    ]);
    assert.equal(pageTwoBody.items[0]?.source, "task");
    assert.equal(pageTwoBody.items[0]?.level, "error");
    assert.equal(pageTwoBody.items[1]?.source, "task");
    assert.equal(pageTwoBody.items[1]?.level, "info");
});

test("/api/status no longer exposes deprecated /tasks route", () => {
    const hasTasksRoute = (statusRouter as any).stack.some((entry: any) => entry.route?.path === "/tasks");
    assert.equal(hasTasksRoute, false);
});

test("GET /api/v1/command paginates and filters live jobs beyond 200 while reporting X-Live-Total-Count", async () => {
    const commandRouter = (await import("./v1/command.js")).default;
    const handler = getRouteHandler(commandRouter as any, "get", "/");
    const ids: number[] = [];
    for (let index = 0; index < 210; index += 1) {
        ids.push(queueModule.CommandQueueManager.push(
            queueModule.CommandNames.RefreshArtist,
            {
                artistId: `artist-${index}`,
                artistName: `Artist ${index}`,
                workflow: "metadata-refresh",
                monitorArtist: false,
                hydrateCatalog: true,
                hydrateAlbumTracks: false,
                scanLibrary: false,
                forceUpdate: false,
            },
            `artist-${index}`,
        ));
    }
    const otherId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});

    const headers = new Map<string, string>();
    const makeRes = () => ({
        statusCode: 200,
        body: undefined as unknown,
        setHeader(name: string, value: string) { headers.set(name, value); },
        status(code: number) { this.statusCode = code; return this; },
        json(payload: unknown) { this.body = payload; return this; },
    });

    const pageOne = makeRes();
    await handler({ query: { type: "RefreshArtist", status: "queued" } }, pageOne);
    assert.equal(pageOne.statusCode, 200);
    assert.equal(headers.get("X-Live-Total-Count"), "210");
    assert.equal((pageOne.body as unknown[]).length, 200);

    const pageTwo = makeRes();
    await handler({ query: { type: "RefreshArtist", status: "queued", liveLimit: "50", liveOffset: "200" } }, pageTwo);
    assert.equal(pageTwo.statusCode, 200);
    const tail = pageTwo.body as Array<{ id: number; type: string }>;
    assert.equal(tail.length, 10);
    assert.ok(tail.every((job) => job.type === "RefreshArtist"));
    assert.ok(!tail.some((job) => job.id === otherId));
    assert.deepEqual(tail.map((job) => job.id), ids.slice(200));

    const unknownType = makeRes();
    await handler({ query: { type: "DoesNotExist" } }, unknownType);
    assert.equal(unknownType.statusCode, 200);
    assert.equal(headers.get("X-Live-Total-Count"), "0");
    assert.deepEqual(unknownType.body, []);
});
