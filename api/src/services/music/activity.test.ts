import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import {
    seedAcceptedProviderTrackMatch,
    seedAcceptedProviderVideoMatch,
} from "../../test-support/normalized-provider-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-activity-"));
process.env.DB_PATH = path.join(tempDir, "discogenius.activity.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;

let dbModule: typeof import("../../database.js");
let commandHistoryModule: typeof import("../commands/command-history.js");
let queueModule: typeof import("../commands/command-queue-manager.js");
let historyEventsModule: typeof import("../commands/history-events.js");

before(async () => {
    dbModule = await import("../../database.js");
    queueModule = await import("../commands/command-queue-manager.js");
    commandHistoryModule = await import("../commands/command-history.js");
    historyEventsModule = await import("../commands/history-events.js");
    dbModule.initDatabase();
});

beforeEach(() => {
    dbModule.db.prepare("DELETE FROM commands").run();
    dbModule.db.prepare("DELETE FROM history_events").run();
    for (const table of ["ProviderItems", "Tracks", "Recordings", "AlbumEditions", "Albums", "ArtistMetadata"]) {
        dbModule.db.prepare(`DELETE FROM ${table}`).run();
    }
});

after(() => {
    dbModule.closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

test("activity page supports pagination and category/status filters", () => {
    const curateArtistId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.CurateArtist,
        { artistId: "album-1", artistName: "album-1", workflow: "curation" },
        "album-1",
    );
    const applyCurationId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.ApplyCuration,
        { expectedArtists: 1 },
    );
    const refreshMetadataId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.RefreshMetadata,
        { target: "library" },
    );
    const healthCheckId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.CheckHealth,
        {},
    );
    const downloadTrackId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadTrack,
        { providerId: "t1", url: "https://listen.tidal.com/track/t1", type: "track" },
        "t1",
    );

    queueModule.CommandQueueManager.markProcessing(refreshMetadataId);
    queueModule.CommandQueueManager.complete(healthCheckId);

    const defaultPage = commandHistoryModule.getActivityPage({ limit: 100, offset: 0 });
    assert.equal(defaultPage.total, 5);
    assert.equal(defaultPage.items.some((item) => item.id === downloadTrackId), true);

    const pendingScans = commandHistoryModule.getActivityPage({
        statuses: ["queued"],
        categories: ["scans"],
        limit: 10,
        offset: 0,
    });
    assert.equal(pendingScans.total, 2);
    assert.deepEqual(
        pendingScans.items.map((item) => item.id),
        [curateArtistId, applyCurationId],
    );
    assert.deepEqual(
        pendingScans.items.map((item) => item.queuePosition),
        [1, 2],
    );

    const pendingScansPage2 = commandHistoryModule.getActivityPage({
        statuses: ["queued"],
        categories: ["scans"],
        limit: 1,
        offset: 1,
    });
    assert.equal(pendingScansPage2.total, 2);
    assert.equal(pendingScansPage2.items.length, 1);
    assert.equal(pendingScansPage2.items[0]?.id, applyCurationId);
    assert.equal(pendingScansPage2.items[0]?.queuePosition, 2);

    const pendingDownloads = commandHistoryModule.getActivityPage({
        statuses: ["queued"],
        categories: ["downloads"],
        limit: 10,
        offset: 0,
    });
    assert.equal(pendingDownloads.total, 1);
    assert.equal(pendingDownloads.items[0]?.id, downloadTrackId);
    assert.equal(pendingDownloads.items[0]?.queuePosition, 1);
});

test("activity summary returns command-surface counts without download queue duplication", () => {
    queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "album-2", artistName: "album-2", workflow: "curation" }, "album-2");

    const metadataId = queueModule.CommandQueueManager.push(queueModule.CommandNames.RefreshMetadata, { target: "all" });
    queueModule.CommandQueueManager.markProcessing(metadataId);

    const healthId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});
    queueModule.CommandQueueManager.fail(healthId, "failed health check");

    queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadTrack,
        { providerId: "t2", url: "https://listen.tidal.com/track/t2", type: "track" },
        "t2",
    );

    const summary = commandHistoryModule.getActivitySummary();
    assert.deepEqual(summary, {
        queued: 2,
        started: 1,
        history: 1,
    });
});

test("activity page computes absolute pending queue positions without scanning the full page set", () => {
    queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "qp-1", artistName: "qp-1", workflow: "curation" }, "qp-1");
    queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "qp-2", artistName: "qp-2", workflow: "curation" }, "qp-2");
    const pendingThirdId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "qp-3", artistName: "qp-3", workflow: "curation" }, "qp-3");
    const completedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});
    queueModule.CommandQueueManager.complete(completedId);

    const mixedPage = commandHistoryModule.getActivityPage({
        statuses: ["queued", "completed"],
        categories: ["scans", "other"],
        limit: 2,
        offset: 0,
    });

    assert.equal(mixedPage.total, 4);
    assert.equal(mixedPage.items.length, 2);
    assert.equal(mixedPage.items[0]?.id, completedId);
    assert.equal(mixedPage.items[0]?.queuePosition, undefined);
    assert.equal(mixedPage.items[1]?.id, pendingThirdId);
    assert.equal(mixedPage.items[1]?.status, "queued");
    assert.equal(mixedPage.items[1]?.queuePosition, 3);
});

test("activity page prioritizes processing downloads ahead of newer pending downloads", () => {
    const processingId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadVideo,
        { providerId: "video-processing", url: "https://listen.tidal.com/video/video-processing", type: "video" },
        "video-processing",
    );
    queueModule.CommandQueueManager.markProcessing(processingId);

    const pendingOneId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadVideo,
        { providerId: "video-pending-1", url: "https://listen.tidal.com/video/video-pending-1", type: "video" },
        "video-pending-1",
    );
    const pendingTwoId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadVideo,
        { providerId: "video-pending-2", url: "https://listen.tidal.com/video/video-pending-2", type: "video" },
        "video-pending-2",
    );

    dbModule.db.prepare("UPDATE commands SET created_at = ?, started_at = ?, updated_at = ? WHERE id = ?")
        .run("2024-04-01 08:00:00", "2024-04-01 08:01:00", "2024-04-01 08:03:00", processingId);
    dbModule.db.prepare("UPDATE commands SET created_at = ?, updated_at = ? WHERE id = ?")
        .run("2024-04-01 08:04:00", "2024-04-01 08:04:00", pendingOneId);
    dbModule.db.prepare("UPDATE commands SET created_at = ?, updated_at = ? WHERE id = ?")
        .run("2024-04-01 08:05:00", "2024-04-01 08:05:00", pendingTwoId);

    const page = commandHistoryModule.getActivityPage({
        statuses: ["queued", "started"],
        categories: ["downloads"],
        limit: 2,
        offset: 0,
    });

    assert.equal(page.total, 3);
    assert.deepEqual(page.items.map((item) => item.id), [processingId, pendingOneId]);
    assert.equal(page.items[0]?.status, "started");
    assert.equal(page.items[1]?.queuePosition, 1);
});

test("activity descriptions resolve download jobs from canonical provider items without legacy provider rows", () => {
    dbModule.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES (?, ?)")
        .run("artist-mbid", "Canonical Artist");
    dbModule.db.prepare(`
        INSERT INTO Albums (
          mbid, artist_mbid, artist_metadata_id, title, primary_type
        )
        VALUES (?, ?, (SELECT id FROM ArtistMetadata WHERE mbid = ?), ?, ?)
    `).run("release-group-mbid", "artist-mbid", "artist-mbid", "Canonical Album", "album");
    dbModule.db.prepare(`
        INSERT INTO AlbumEditions (
          mbid, release_group_mbid, release_group_id, artist_mbid,
          artist_metadata_id, title, track_count, media_count
        )
        VALUES (
          ?, ?, (SELECT id FROM Albums WHERE mbid = ?), ?,
          (SELECT id FROM ArtistMetadata WHERE mbid = ?), ?, ?, ?
        )
    `).run(
        "release-mbid", "release-group-mbid", "release-group-mbid",
        "artist-mbid", "artist-mbid", "Canonical Album", 1, 1,
    );
    dbModule.db.prepare(`
        INSERT INTO Recordings (
          mbid, title, artist_mbid, artist_metadata_id, is_video
        )
        VALUES
          (?, ?, ?, (SELECT id FROM ArtistMetadata WHERE mbid = ?), ?),
          (?, ?, ?, (SELECT id FROM ArtistMetadata WHERE mbid = ?), ?)
    `).run(
        "recording-mbid",
        "Canonical Track",
        "artist-mbid",
        "artist-mbid",
        0,
        "video-recording-mbid",
        "Canonical Video",
        "artist-mbid",
        "artist-mbid",
        1,
    );
    dbModule.db.prepare(`
        INSERT INTO Tracks (
          mbid, release_mbid, album_edition_id, recording_mbid, recording_id,
          title, medium_position, position
        )
        VALUES (
          ?, ?, (SELECT id FROM AlbumEditions WHERE mbid = ?), ?,
          (SELECT id FROM Recordings WHERE mbid = ?), ?, ?, ?
        )
    `).run(
        "track-mbid", "release-mbid", "release-mbid", "recording-mbid",
        "recording-mbid", "Canonical Track", 1, 1,
    );
    seedAcceptedProviderTrackMatch(dbModule.db, {
        provider: "tidal",
        providerEditionId: "provider-album",
        providerTrackId: "provider-track",
        releaseMbid: "release-mbid",
        trackMbid: "track-mbid",
    });
    const videoRecording = dbModule.db.prepare(
        "SELECT id FROM Recordings WHERE mbid = 'video-recording-mbid'",
    ).get() as { id: number };
    seedAcceptedProviderVideoMatch(dbModule.db, {
        provider: "tidal",
        providerVideoId: "provider-video",
        recordingId: videoRecording.id,
        title: "Canonical Video",
    });

    const albumJobId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadAlbum,
        { providerId: "provider-album" },
        "provider-album",
    );
    const trackJobId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadTrack,
        { providerId: "provider-track" },
        "provider-track",
    );
    const videoJobId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.DownloadVideo,
        { providerId: "provider-video" },
        "provider-video",
    );

    const page = commandHistoryModule.getActivityPage({
        statuses: ["queued"],
        categories: ["downloads"],
        limit: 10,
        offset: 0,
    });

    const descriptionById = new Map(page.items.map((item) => [item.id, item.description]));
    assert.equal(descriptionById.get(albumJobId), "Canonical Album by Canonical Artist");
    assert.equal(descriptionById.get(trackJobId), "Canonical Track on Canonical Album by Canonical Artist");
    assert.equal(descriptionById.get(videoJobId), "Canonical Video by Canonical Artist");
});

test("activity events page merges task and history events with deterministic newest-first ordering", () => {
    const pendingId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "events-album", artistName: "events-album", workflow: "curation" }, "events-album");
    const completedId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CheckHealth, {});
    queueModule.CommandQueueManager.complete(completedId);

    const historyImportedId = historyEventsModule.recordHistoryEvent({
        eventType: historyEventsModule.HISTORY_EVENT_TYPES.TrackFileImported,
        sourceTitle: "Imported item",
    });
    const historyFailedId = historyEventsModule.recordHistoryEvent({
        eventType: historyEventsModule.HISTORY_EVENT_TYPES.DownloadFailed,
        sourceTitle: "Failed item",
    });

    dbModule.db.prepare("UPDATE commands SET created_at = ? WHERE id = ?").run("2024-02-01 08:00:00", pendingId);
    dbModule.db.prepare("UPDATE commands SET created_at = ?, started_at = ?, completed_at = ? WHERE id = ?")
        .run("2024-02-02 08:00:00", "2024-02-02 08:01:00", "2024-02-02 08:02:00", completedId);
    dbModule.db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run("2024-02-03 08:00:00", historyImportedId);
    dbModule.db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run("2024-02-04 08:00:00", historyFailedId);

    const page = commandHistoryModule.getActivityEventsPage({ limit: 10, offset: 0 });
    assert.equal(page.total, 4);
    assert.equal(page.items.length, 4);
    assert.deepEqual(page.items.map((item) => item.id), [
        `history:${historyFailedId}`,
        `history:${historyImportedId}`,
        `task:${completedId}`,
        `task:${pendingId}`,
    ]);
    assert.equal(page.items[0]?.level, "error");
    assert.equal(page.items[1]?.level, "info");
    assert.equal(page.items[2]?.source, "task");
    assert.equal(page.items[3]?.source, "task");
    assert.equal(page.hasMore, false);
});

test("activity events page pagination returns limit/offset/hasMore consistently", () => {
    const taskId = queueModule.CommandQueueManager.push(queueModule.CommandNames.CurateArtist, { artistId: "events-pagination", artistName: "events-pagination", workflow: "curation" }, "events-pagination");
    const historyOneId = historyEventsModule.recordHistoryEvent({
        eventType: historyEventsModule.HISTORY_EVENT_TYPES.TrackFileImported,
        sourceTitle: "Imported A",
    });
    const historyTwoId = historyEventsModule.recordHistoryEvent({
        eventType: historyEventsModule.HISTORY_EVENT_TYPES.TrackFileImported,
        sourceTitle: "Imported B",
    });

    dbModule.db.prepare("UPDATE commands SET created_at = ? WHERE id = ?").run("2024-03-01 08:00:00", taskId);
    dbModule.db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run("2024-03-02 08:00:00", historyOneId);
    dbModule.db.prepare("UPDATE history_events SET date = ? WHERE id = ?").run("2024-03-03 08:00:00", historyTwoId);

    const firstPage = commandHistoryModule.getActivityEventsPage({ limit: 2, offset: 0 });
    assert.equal(firstPage.total, 3);
    assert.equal(firstPage.limit, 2);
    assert.equal(firstPage.offset, 0);
    assert.equal(firstPage.items.length, 2);
    assert.equal(firstPage.hasMore, true);
    assert.deepEqual(firstPage.items.map((item) => item.id), [
        `history:${historyTwoId}`,
        `history:${historyOneId}`,
    ]);

    const secondPage = commandHistoryModule.getActivityEventsPage({ limit: 2, offset: 2 });
    assert.equal(secondPage.total, 3);
    assert.equal(secondPage.limit, 2);
    assert.equal(secondPage.offset, 2);
    assert.equal(secondPage.items.length, 1);
    assert.equal(secondPage.hasMore, false);
    assert.equal(secondPage.items[0]?.id, `task:${taskId}`);
});

test("activity page surfaces started tasks ahead of >100 newer queued tasks on default /queue/tasks query (#172)", () => {
    const startedId = queueModule.CommandQueueManager.push(
        queueModule.CommandNames.CurateArtist,
        { artistId: "album-started", artistName: "album-started", workflow: "curation" },
        "album-started",
    );
    queueModule.CommandQueueManager.markProcessing(startedId);
    dbModule.db.prepare("UPDATE commands SET created_at = '2024-05-01 08:00:00', started_at = '2024-05-01 08:00:05' WHERE id = ?")
        .run(startedId);

    for (let i = 0; i < 105; i++) {
        const queuedId = queueModule.CommandQueueManager.push(
            queueModule.CommandNames.CurateArtist,
            { artistId: `album-queued-${i}`, artistName: `album-queued-${i}`, workflow: "curation" },
            `album-queued-${i}`,
        );
        const sec = String(i % 60).padStart(2, "0");
        const min = String(Math.floor(i / 60) + 1).padStart(2, "0");
        dbModule.db.prepare("UPDATE commands SET created_at = ? WHERE id = ?")
            .run(`2024-05-01 08:${min}:${sec}`, queuedId);
    }

    const page = commandHistoryModule.getActivityPage({
        statuses: ["queued", "started", "completed", "failed", "cancelled"],
        categories: ["scans", "other"],
        limit: 100,
        offset: 0,
    });

    assert.equal(page.total, 106);
    assert.equal(page.items.length, 100);
    assert.equal(page.items[0]?.id, startedId);
    assert.equal(page.items[0]?.status, "started");
});

