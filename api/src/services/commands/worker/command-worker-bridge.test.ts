import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-worker-bridge-"));
const configDir = path.join(tempRoot, "config");
fs.mkdirSync(configDir, { recursive: true });
process.env.DB_PATH = path.join(tempRoot, "active.db");
process.env.DISCOGENIUS_CONFIG_DIR = configDir;
process.env.DISCOGENIUS_DISABLE_DOWNLOADS = "1";
process.env.DISCOGENIUS_SCHEDULER_THREAD_LIMIT = "1";

import { sqliteWriteMutexWorkerData } from "../../../database/sqlite-write-mutex.js";
import {
    COMMAND_WORKER_MARKER,
    forwardCacheInvalidate,
    forwardEventToMain,
    forwardMediaServerChange,
    isCommandWorker,
} from "./command-worker-protocol.js";

interface CollectedMessage {
    kind: string;
    [key: string]: unknown;
}

test.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("bridge forwarders are inert on the main thread", () => {
    assert.equal(isCommandWorker(), false, "main thread is not a command worker");
    // No parentPort on the main thread — these must be safe no-ops, not throws.
    assert.doesNotThrow(() => forwardEventToMain("command.updated", { id: 1 }));
    assert.doesNotThrow(() => forwardCacheInvalidate("all"));
    assert.doesNotThrow(() => forwardMediaServerChange({
        folders: ["/music/Bastille/Bad Blood"],
        videoArtist: { name: "Bastille", mbid: null },
    }));
});

test("command worker bridge forwards events + cache invalidations + media server changes across the thread boundary", async () => {
    // Spawn through the same bootstrap the pool uses in dev/tests: a plain-JS
    // shim that registers tsx inside the worker, then imports the .ts fixture
    // (whose .js-suffixed imports would otherwise not resolve in the worker).
    const bootstrapUrl = new URL("./command-worker-bootstrap.mjs", import.meta.url);
    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./command-worker-bridge.fixture${fixtureExt}`, import.meta.url);
    const worker = new Worker(bootstrapUrl, {
        workerData: {
            [COMMAND_WORKER_MARKER]: true,
            __entry: fixtureUrl.href,
            ...sqliteWriteMutexWorkerData(),
        },
    });

    const messages: CollectedMessage[] = [];
    const finished = new Promise<void>((resolve, reject) => {
        worker.on("message", (message: CollectedMessage) => {
            messages.push(message);
            if (message.kind === "done") resolve();
        });
        worker.on("error", reject);
    });

    worker.postMessage({ kind: "run", job: { id: 42, name: "RefreshArtist", payload: {} } });
    await finished;
    await worker.terminate();

    // The workerData marker makes isCommandWorker() true inside a spawned command worker.
    const probe = messages.find((m) => m.kind === "probe");
    assert.equal(probe?.isCommandWorker, true, "isCommandWorker() should be true inside the spawned worker");

    // appEvents emissions are bridged as {kind:'event', event, payload}.
    const event = messages.find((m) => m.kind === "event");
    assert.ok(event, "expected a forwarded event message");
    assert.equal(event.event, "command.updated");
    assert.deepEqual(event.payload, { id: 42, status: "started" });

    // download-state invalidations are bridged as {kind:'cacheInvalidate', target, key?}.
    const albumInvalidation = messages.find((m) => m.kind === "cacheInvalidate" && m.target === "album");
    assert.ok(albumInvalidation, "expected an album cache invalidation");
    assert.equal(albumInvalidation.key, "A1");
    assert.ok(
        messages.some((m) => m.kind === "cacheInvalidate" && m.target === "all"),
        "expected an all-cache invalidation",
    );

    // ImportDownload progress is bridged as {kind:'importProgress', commandId, state}.
    const importProgress = messages.find((m) => m.kind === "importProgress");
    assert.ok(importProgress, "expected a forwarded import progress message");
    assert.equal(importProgress.commandId, 42);
    assert.deepEqual(importProgress.state, { progress: 50, state: "importing" });

    // Media-server folder and video-artist notifications are bridged to the main thread.
    const folderChange = messages.find((m) => m.kind === "mediaServerChange" && Array.isArray(m.folders));
    assert.ok(folderChange, "expected a forwarded mediaServerChange folders message");
    assert.deepEqual(folderChange.folders, [path.resolve("/music/Bastille/Bad Blood")]);

    const videoArtistChange = messages.find((m) => m.kind === "mediaServerChange" && m.videoArtist);
    assert.ok(videoArtistChange, "expected a forwarded mediaServerChange videoArtist message");
    assert.deepEqual(videoArtistChange.videoArtist, {
        name: "Bastille",
        mbid: "aa111111-1111-4111-8111-111111111111",
    });
});

test("CommandWorkerPool routes worker mediaServerChange messages into main-thread media server notifications", async () => {
    const database = await import("../../../database.js");
    database.initDatabase();
    const configModule = await import("../../config/config.js");
    const mediaChanges = await import("../../media-servers/library-changes.js");
    const { CommandWorkerPool } = await import("./command-worker-pool.js");

    const musicRoot = path.join(tempRoot, "music");
    const spatialRoot = path.join(tempRoot, "spatial");
    const videoRoot = path.join(tempRoot, "video");
    const albumFolder = path.join(musicRoot, "Bastille", "Bad Blood");
    fs.mkdirSync(albumFolder, { recursive: true });
    fs.mkdirSync(spatialRoot, { recursive: true });
    fs.mkdirSync(videoRoot, { recursive: true });

    const plexCalls: Array<{ method: string; url: string }> = [];
    const plexServer = http.createServer((req, res) => {
        plexCalls.push({ method: req.method ?? "GET", url: req.url ?? "/" });
        if (req.url === "/library/sections") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                MediaContainer: {
                    Directory: [{ key: "1", title: "Music", type: "artist", Location: [{ path: "/music" }] }],
                },
            }));
            return;
        }
        if (req.url?.startsWith("/library/sections/1/all?type=8")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                MediaContainer: {
                    totalSize: 1,
                    Metadata: [{
                        ratingKey: "501",
                        title: "Bastille",
                        guid: "mbid://aa111111-1111-4111-8111-111111111111",
                        Guid: [],
                    }],
                },
            }));
            return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
    });

    await new Promise<void>((resolve) => plexServer.listen(0, "127.0.0.1", () => resolve()));
    const plexPort = (plexServer.address() as { port: number }).port;
    const plexUrl = `http://127.0.0.1:${plexPort}`;

    configModule.updateConfig("path", { music_path: musicRoot, spatial_path: spatialRoot, video_path: videoRoot });
    configModule.updateConfig("media_servers", {
        plex_enabled: true,
        plex_url: plexUrl,
        plex_token: "worker-bridge-token",
        plex_music_path: "/music",
        plex_spatial_path: "/atmos",
        plex_video_path: "/clips",
        jellyfin_enabled: false,
    });

    const fixtureExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const fixtureUrl = new URL(`./command-worker-bridge.fixture${fixtureExt}`, import.meta.url);
    CommandWorkerPool.configureTestWorkerEntry(fixtureUrl.href);
    CommandWorkerPool.start();
    try {
        await CommandWorkerPool.run({
            id: 77,
            name: "RefreshArtist",
            payload: {
                mediaServerFolders: [albumFolder],
                mediaServerVideoArtist: { name: "Bastille", mbid: "AA111111-1111-4111-8111-111111111111" },
            },
        } as never);
    } finally {
        await CommandWorkerPool.stop();
        CommandWorkerPool.configureTestWorkerEntry(null);
    }

    try {
        await mediaChanges.tellMediaServers();
        const scannedPaths = plexCalls
            .filter((call) => call.url.includes("/refresh?path="))
            .map((call) => new URL(call.url, plexUrl).searchParams.get("path"));
        assert.deepEqual(scannedPaths, ["/music/Bastille/Bad Blood"]);
        assert.ok(
            plexCalls.some((call) => call.method === "PUT" && call.url === "/library/metadata/501/refresh"),
            "expected main-thread Plex artist refresh for worker-reported video artist",
        );
    } finally {
        await new Promise<void>((resolve) => plexServer.close(() => resolve()));
        database.closeDatabase();
    }
});
