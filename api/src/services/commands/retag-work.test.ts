import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";

const { tempDir } = prepareActiveSchemaEnv("retag-work");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let queue: typeof import("./command-queue-manager.js");
let work: typeof import("./retag-work.js");
let context: typeof import("./command-context.js");
let config: typeof import("../config/config.js");
let ids: number[];
let records: typeof import("./command-file-work-repository.js");

before(async () => {
    database = await openActiveSchemaDb();
    queue = await import("./command-queue-manager.js");
    work = await import("./retag-work.js");
    records = await import("./command-file-work-repository.js");
    context = await import("./command-context.js");
    config = await import("../config/config.js");
    const artist = database.db.prepare("INSERT INTO ArtistMetadata (mbid, name) VALUES ('retag-artist', 'Bastille')").run().lastInsertRowid;
    const recording = database.db.prepare("INSERT INTO Recordings (foreign_recording_id, mbid, title, artist_mbid) VALUES ('retag-recording', 'retag-recording', 'Pompeii', 'retag-artist')").run().lastInsertRowid;
    ids = Array.from({ length: 251 }, (_, i) => Number(database.db.prepare(`
        INSERT INTO TrackFiles (artist_metadata_id, recording_id, file_path, filename, relative_path, library_root, extension, file_type, library_slot)
        VALUES (?, ?, ?, ?, ?, ?, 'flac', 'track', 'stereo')
    `).run(artist, recording, path.join(tempDir, `missing-${i}.flac`), `missing-${i}.flac`, `missing-${i}.flac`, tempDir).lastInsertRowid));
});
beforeEach(() => {
    database.db.prepare("DELETE FROM commands").run();
    config.updateConfig("metadata", { write_audio_tags_policy: "all_files" });
});
after(() => closeActiveSchemaDb(database.dbModule, tempDir));

function claim(workerId: string) {
    const id = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { ids });
    return queue.CommandQueueManager.claimForExecution(id, workerId, 60_000)!;
}

// A run of more than five seconds leaves a background progress save behind, and a direct write fails while one waits its turn.
async function retag(...[job, ...rest]: Parameters<typeof work.runRetagWorkUnit>) {
    try {
        return await work.runRetagWorkUnit(job, ...rest);
    } finally {
        await database.dbModule.withSqliteWriteGate(() => queue.CommandQueueManager.updateState(job.id, { workerId: job.worker_id! }));
        // Lets a save pass that joined the queue while the line above waited.
        await database.dbModule.withSqliteWriteGate(() => {});
    }
}

test("retag resumes its exact settled file plan after a database reopen", async (t) => {
    const job = claim("unit-one");
    const finished = await retag(job, context.buildHandlerContext(), () => ids);
    assert.equal(finished.missing, 251);
    assert.equal(records.CommandFileWorkRepository.get(job.id)?.cursor, 251);
    const last = database.db.prepare("SELECT ordinal, track_file_id FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal DESC LIMIT 1").get(job.id) as { ordinal: number; track_file_id: number };
    database.db.prepare(`UPDATE CommandFileWork SET status = 'pending', missing = 0, settled_at = NULL WHERE command_id = ? AND ordinal = ?`)
        .run(job.id, last.ordinal);
    database.db.prepare("UPDATE CommandFileWorkPlans SET cursor = 250, missing = 250 WHERE command_id = ?").run(job.id);
    assert.equal(queue.CommandQueueManager.recoverOwnedCommand({
        id: job.id, workerId: job.worker_id!, reason: "process interrupted", maxAttempts: 5, retryDelayMs: 0,
    }).outcome, "requeued");
    database.dbModule.closeDatabase();
    database.dbModule.initDatabase();
    const next = queue.CommandQueueManager.claimForExecution(job.id, "unit-two", 60_000);
    assert.ok(next);
    const tags = await import("../mediafiles/audio-tag-service.js");
    const opened: number[] = [];
    t.mock.method(tags.AudioTagService, "createRetagSession", () => ({
        apply: async (fileIds: number[]) => {
            opened.push(...fileIds);
            return { retagged: 0, skipped: 0, missing: 1, errors: [] };
        },
        close: () => {},
    }));
    const result = await retag(next, context.buildHandlerContext(), () => { throw new Error("Scope must not be reselected"); });
    assert.deepEqual(opened, [last.track_file_id]);
    assert.equal(result.missing, 251);
    assert.equal(result.errors.length, 0);
    assert.deepEqual((database.db.prepare("SELECT track_file_id FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal").all(job.id) as Array<{ track_file_id: number }>).map(row => row.track_file_id), ids);
    assert.equal(await context.persistCommandOutcome(next, null), "completed");
});

test("tag stripping settles one album without reselecting a complete plan", async () => {
    const job = claim("strip-one");
    const result = await retag(job, context.buildHandlerContext(), () => ids, true);
    assert.equal(result.missing, 251);
    assert.equal(records.CommandFileWorkRepository.get(job.id)?.cursor, 251);
    assert.equal((database.db.prepare("SELECT operation, plan_complete FROM CommandFileWorkPlans WHERE command_id = ?").get(job.id) as { operation: string; plan_complete: number }).operation, "strip");
    assert.equal((database.db.prepare("SELECT plan_complete FROM CommandFileWorkPlans WHERE command_id = ?").get(job.id) as { plan_complete: number }).plan_complete, 1);
    database.db.prepare("UPDATE CommandFileWorkPlans SET cursor = 250, missing = 250 WHERE command_id = ?").run(job.id);
    database.db.prepare("UPDATE CommandFileWork SET status = 'pending', missing = 0 WHERE command_id = ? AND ordinal = 250").run(job.id);
    const resumed = await retag(job, context.buildHandlerContext(), () => { throw new Error("Must not reselect"); }, true);
    assert.equal(resumed.missing, 251);
});

test("a settings change cannot silently mix tag policies across a stored plan", async () => {
    const job = claim("policy-one");
    await retag(job, context.buildHandlerContext(), () => ids);
    config.updateConfig("metadata", { write_audio_tags_policy: "no" });
    await assert.rejects(retag(job, context.buildHandlerContext(), () => { throw new Error("must not reselect"); }), /settings changed/);
    assert.equal(records.CommandFileWorkRepository.get(job.id)?.cursor, 251);
});

test("retired ownership stops before the album is opened", async () => {
    const job = claim("retired-owner");
    const ctx = context.buildHandlerContext();
    ctx.yieldToEventLoop = () => database.dbModule.withSqliteWriteGate(() => { queue.CommandQueueManager.fail(job.id, "Ownership retired", job.worker_id!); });
    await assert.rejects(retag(job, ctx, () => ids), /ownership changed/);
    const plan = records.CommandFileWorkRepository.get(job.id);
    assert.equal(plan?.cursor, 0);
    assert.equal(plan?.missing, 0);
    assert.equal(database.db.prepare("SELECT 1 FROM CommandFileWork WHERE command_id = ? AND status = 'started'").get(job.id), undefined);
});

test("settling one file claims the next in the same transaction", () => {
    const job = claim("settle-and-claim");
    const repo = records.CommandFileWorkRepository;
    repo.create(job.id, job.worker_id!, "settle-claim", repo.prepare(ids.slice(0, 3)));
    assert.equal(repo.begin(job.id, job.worker_id!).id, ids[0]);
    database.db.exec(`CREATE TRIGGER abort_next_claim BEFORE UPDATE ON CommandFileWork
        WHEN NEW.ordinal = 1 AND NEW.status = 'started'
        BEGIN SELECT RAISE(ABORT, 'killed while claiming the next file'); END;`);
    try {
        assert.throws(() => repo.settleAndClaimNext(job.id, job.worker_id!, ids[0],
            { retagged: 0, skipped: 1, missing: 0, errors: [] }, true), /claiming the next file/);
        assert.equal(repo.get(job.id)?.cursor, 0);
        assert.deepEqual(database.db.prepare("SELECT ordinal, status FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal").all(job.id), [
            { ordinal: 0, status: "started" },
            { ordinal: 1, status: "pending" },
            { ordinal: 2, status: "pending" },
        ]);
    } finally {
        database.db.exec("DROP TRIGGER abort_next_claim");
    }
    const step = repo.settleAndClaimNext(job.id, job.worker_id!, ids[0],
        { retagged: 0, skipped: 1, missing: 0, errors: [] }, true);
    assert.equal(step.plan.cursor, 1);
    assert.equal(step.next?.id, ids[1]);
    assert.equal(step.replannedId, null);
    assert.deepEqual(database.db.prepare("SELECT ordinal, status FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal").all(job.id), [
        { ordinal: 0, status: "settled" },
        { ordinal: 1, status: "started" },
        { ordinal: 2, status: "pending" },
    ]);
});

test("an interrupted file intent stays failed until an explicit retry resumes its exact identity", async () => {
    const job = claim("interrupted-file-owner");
    const repo = records.CommandFileWorkRepository;
    repo.create(job.id, job.worker_id!, "journal-test", repo.prepare(ids));
    const file = repo.begin(job.id, job.worker_id!);
    assert.equal(file.id, ids[0]);
    assert.equal(queue.CommandQueueManager.recoverOwnedCommand({ id: job.id, workerId: job.worker_id!,
        reason: "process interrupted", maxAttempts: 1, retryDelayMs: 0 }).outcome, "failed");
    assert.equal(repo.get(job.id)?.cursor, 0);
    assert.throws(() => repo.settle(job.id, job.worker_id!, file.id,
        { retagged: 1, skipped: 0, missing: 0, errors: [] }), /ownership changed/);
    queue.CommandQueueManager.retry(job.id);
    const next = queue.CommandQueueManager.claimForExecution(job.id, "explicit-retry-owner", 60_000)!;
    assert.equal(repo.begin(job.id, next.worker_id!).id, file.id);
    repo.settle(job.id, next.worker_id!, file.id, { retagged: 0, skipped: 0, missing: 1, errors: [] });
    assert.equal(repo.get(job.id)?.cursor, 1);
});

test("retag journal refuses a changed catalogue identity before writing or settling a file", () => {
    const job = claim("identity-owner");
    const repo = records.CommandFileWorkRepository;
    repo.create(job.id, job.worker_id!, "identity-test", repo.prepare(ids));
    const previous = database.db.prepare("SELECT recording_id FROM TrackFiles WHERE id = ?").get(ids[0]) as { recording_id: number };
    try {
        database.db.prepare("UPDATE TrackFiles SET recording_id = NULL WHERE id = ?").run(ids[0]);
        assert.throws(() => repo.begin(job.id, job.worker_id!), /changed catalogue identity/);
        database.db.prepare("UPDATE TrackFiles SET recording_id = ? WHERE id = ?").run(previous.recording_id, ids[0]);
        const file = repo.begin(job.id, job.worker_id!);
        database.db.prepare("UPDATE TrackFiles SET recording_id = NULL WHERE id = ?").run(ids[0]);
        assert.throws(() => repo.settle(job.id, job.worker_id!, file.id,
            { retagged: 0, skipped: 1, missing: 0, errors: [] }), /changed identity/);
        assert.equal(repo.get(job.id)?.cursor, 0);
    } finally {
        database.db.prepare("UPDATE TrackFiles SET recording_id = ? WHERE id = ?").run(previous.recording_id, ids[0]);
    }
});

test("one file changing identity mid-plan is re-planned alone and never fails the library-wide retag", async () => {
    const job = claim("identity-isolation");
    const repo = records.CommandFileWorkRepository;
    repo.create(job.id, job.worker_id!, "unused", repo.prepare(ids));
    database.db.prepare("DELETE FROM CommandFileWork WHERE command_id = ?").run(job.id);
    database.db.prepare("DELETE FROM CommandFileWorkPlans WHERE command_id = ?").run(job.id);
    const previous = database.db.prepare("SELECT canonical_recording_mbid FROM TrackFiles WHERE id = ?").get(ids[3]) as { canonical_recording_mbid: string | null };
    const ctx = context.buildHandlerContext();
    let yields = 0;
    // Simulate a concurrent import re-identifying file #4 after the plan exists.
    ctx.yieldToEventLoop = async () => {
        if (++yields === 1) await database.dbModule.withSqliteWriteGate(() => {
            database.db.prepare("UPDATE TrackFiles SET canonical_recording_mbid = 're-identified-by-import' WHERE id = ?").run(ids[3]);
        });
    };
    try {
        const result = await retag(job, ctx, () => ids);
        const plan = records.CommandFileWorkRepository.get(job.id)!;
        assert.equal(plan.cursor, plan.total, JSON.stringify({ plan, result }));
        assert.equal(result.missing + result.skipped + result.retagged, 251, JSON.stringify({ plan, result }));
        assert.equal(result.errors.length, 0);
        assert.deepEqual(result.identityChanged, [ids[3]]);
        assert.equal(result.identityChangedCount, 1);
    } finally {
        database.db.prepare("UPDATE TrackFiles SET canonical_recording_mbid = ? WHERE id = ?").run(previous.canonical_recording_mbid, ids[3]);
    }
});

test("retrying failed file outcomes preserves earlier evidence and excludes successful files", () => {
    const job = claim("outcome-owner");
    const repo = records.CommandFileWorkRepository;
    repo.create(job.id, job.worker_id!, "outcome-test", repo.prepare(ids.slice(0, 2)));
    repo.begin(job.id, job.worker_id!);
    repo.settle(job.id, job.worker_id!, ids[0], { retagged: 0, skipped: 0, missing: 0, errors: [{ id: ids[0], error: "unreadable file" }] });
    repo.begin(job.id, job.worker_id!);
    repo.settle(job.id, job.worker_id!, ids[1], { retagged: 0, skipped: 1, missing: 0, errors: [] });
    queue.CommandQueueManager.fail(job.id, "one file failed", job.worker_id!);
    queue.CommandQueueManager.retry(job.id);
    const next = queue.CommandQueueManager.claimForExecution(job.id, "retry-failed-owner", 60_000)!;
    assert.equal(repo.retryFailed(job.id, next.worker_id!).total, 1);
    assert.equal(repo.begin(job.id, next.worker_id!).id, ids[0]);
    assert.equal((database.db.prepare("SELECT COUNT(*) n FROM CommandFileWork WHERE command_id = ? AND generation = 1").get(job.id) as { n: number }).n, 2);
    assert.deepEqual(repo.errors(job.id), []);
});

test("a file journal cannot settle an ambiguous or foreign-file outcome", () => {
    const job = claim("exact-outcome-owner");
    const repo = records.CommandFileWorkRepository;
    repo.create(job.id, job.worker_id!, "exact-outcome", repo.prepare(ids.slice(0, 1)));
    repo.begin(job.id, job.worker_id!);
    for (const result of [
        { retagged: 0, skipped: 0, missing: 0, errors: [] },
        { retagged: 1, skipped: 1, missing: 0, errors: [] },
        { retagged: 0, skipped: 0, missing: 0, errors: [{ id: ids[1], error: "another file failed" }] },
    ]) {
        assert.throws(() => repo.settle(job.id, job.worker_id!, ids[0], result), /exactly file/);
    }
    assert.equal(repo.get(job.id)?.cursor, 0);
});

test("unchanged fingerprints are skipped without opening the file", async (t) => {
    const tags = await import("../mediafiles/audio-tag-service.js");
    const desired = tags.AudioTagService.desiredManagedFingerprints(ids);
    assert.equal(desired.size, ids.length);
    const stamp = database.db.prepare("UPDATE TrackFiles SET managed_tag_fingerprint = ? WHERE id = ?");
    database.db.transaction(() => {
        for (const [fileId, fingerprint] of desired) stamp.run(fingerprint, fileId);
    })();
    try {
        t.mock.method(tags.AudioTagService, "createRetagSession", () => ({
            apply: async () => { throw new Error("fingerprint skip opened a file"); },
            close: () => {},
        }));
        const job = claim("fingerprint-skip");
        const result = await retag(job, context.buildHandlerContext(), () => ids);
        assert.equal(result.skipped, ids.length);
        assert.equal(result.missing, 0);
        assert.equal(result.retagged, 0);
        assert.deepEqual(result.errors, []);
        assert.equal(records.CommandFileWorkRepository.get(job.id)?.cursor, ids.length);
    } finally {
        database.db.prepare("UPDATE TrackFiles SET managed_tag_fingerprint = NULL").run();
    }
});

test("the first album starts before the rest of the library is planned", async (t) => {
    const artist = (database.db.prepare("SELECT id FROM ArtistMetadata LIMIT 1").get() as { id: number }).id;
    const recording = (database.db.prepare("SELECT id FROM Recordings LIMIT 1").get() as { id: number }).id;
    const insert = database.db.prepare(`INSERT INTO TrackFiles (
        artist_metadata_id, recording_id, file_path, filename, relative_path, library_root, extension, file_type, library_slot
    ) VALUES (?, ?, ?, ?, ?, ?, 'flac', 'track', 'stereo')`);
    const make = (folder: string, count: number) => Array.from({ length: count }, (_, index) => {
        const name = `${folder}-${index}.flac`;
        const filePath = path.join(tempDir, folder, name);
        return Number(insert.run(artist, recording, filePath, name, `${folder}/${name}`, tempDir).lastInsertRowid);
    });
    const albumA = make("album-a", 2);
    const albumB = make("album-b", 3);
    const selected = [...albumA, ...albumB];
    const commandId = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { ids: selected });
    const job = queue.CommandQueueManager.claimForExecution(commandId, "stream-plan", 60_000);
    assert.ok(job);
    const tags = await import("../mediafiles/audio-tag-service.js");
    let observed = false;
    t.mock.method(tags.AudioTagService, "createRetagSession", () => ({
        apply: async (fileIds: number[]) => {
            if (!observed) {
                observed = true;
                const plan = records.CommandFileWorkRepository.get(job.id)!;
                assert.equal(plan.plan_complete, 0);
                assert.equal(plan.total, albumA.length);
                assert.equal(plan.cursor, 0);
                const rows = database.db.prepare("SELECT track_file_id FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal")
                    .all(job.id) as Array<{ track_file_id: number }>;
                assert.deepEqual(rows.map(row => row.track_file_id), albumA);
            }
            assert.equal(fileIds.length, 1);
            return { retagged: 0, skipped: 0, missing: 1, errors: [] };
        },
        close: () => {},
    }));
    const result = await retag(job, context.buildHandlerContext(), () => selected);
    assert.equal(observed, true);
    const plan = records.CommandFileWorkRepository.get(job.id)!;
    assert.equal(plan.plan_complete, 1);
    assert.equal(plan.total, selected.length);
    assert.equal(plan.cursor, selected.length);
    assert.equal(result.missing, selected.length);
    assert.deepEqual(result.errors, []);
});

test("retag progress reports upfront total, monotonic percent, retagged/unchanged, rate, ETA, and current album", async (t) => {
    const artist = (database.db.prepare("SELECT id FROM ArtistMetadata LIMIT 1").get() as { id: number }).id;
    const recording = (database.db.prepare("SELECT id FROM Recordings LIMIT 1").get() as { id: number }).id;
    const insert = database.db.prepare(`INSERT INTO TrackFiles (
        artist_metadata_id, recording_id, file_path, filename, relative_path, library_root, extension, file_type, library_slot
    ) VALUES (?, ?, ?, ?, ?, ?, 'flac', 'track', 'stereo')`);
    const make = (folder: string, count: number) => Array.from({ length: count }, (_, index) => {
        const name = `${folder}-${index}.flac`;
        const filePath = path.join(tempDir, folder, name);
        return Number(insert.run(artist, recording, filePath, name, `${folder}/${name}`, tempDir).lastInsertRowid);
    });
    const albumA = make("progress-album-a", 2);
    const albumB = make("progress-album-b", 3);
    const selected = [...albumA, ...albumB];

    const commandId = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { ids: selected });
    const job = queue.CommandQueueManager.claimForExecution(commandId, "progress-ux", 60_000)!;
    let fakeNow = Date.parse("2026-12-28T00:00:00.000Z");
    t.mock.method(Date, "now", () => fakeNow);

    const tags = await import("../mediafiles/audio-tag-service.js");
    t.mock.method(tags.AudioTagService, "createRetagSession", () => ({
        apply: async (fileIds: number[]) => {
            fakeNow += 30 * 60_000; // 30m per file -> 2 files/hour
            const isRetagged = fileIds[0] === albumA[0];
            return { retagged: isRetagged ? 1 : 0, skipped: isRetagged ? 0 : 1, missing: 0, errors: [] };
        },
        close: () => {},
    }));

    const updates: Array<{ progress?: number; description?: string }> = [];
    const baseCtx = context.buildHandlerContext();
    const ctx = {
        ...baseCtx,
        updateCommandDescription(current: typeof job, options: { progress?: number; description?: string }) {
            updates.push(options);
            baseCtx.updateCommandDescription(current, options);
        },
    };

    const result = await retag(job, ctx, () => selected);
    assert.equal(result.retagged, 1);
    assert.equal(result.skipped, 4);
    assert.ok(updates.length >= 3, `expected opening + 2 album updates, got ${JSON.stringify(updates)}`);

    // Upfront total before first album completes, with no rate/ETA at elapsed=0.
    assert.equal(updates[0].description, "Retag: 0/5 files (0 retagged, 0 unchanged)");
    // After album A (2 files in 1h -> 2 files/hour, 3 left -> ETA 1h 30m).
    assert.equal(
        updates[1].description,
        "Retag: 2/5 files (1 retagged, 1 unchanged), 2 files/hour, ETA 1h 30m — progress-album-a",
    );
    // After album B (5 files in 2.5h -> 2 files/hour, 0 left -> ETA 0m).
    assert.equal(
        updates[2].description,
        "Retag: 5/5 files (1 retagged, 4 unchanged), 2 files/hour, ETA 0m — progress-album-b",
    );
    // Progress is strictly non-decreasing.
    const percents = updates.map((entry) => entry.progress ?? 0);
    for (let i = 1; i < percents.length; i += 1) {
        assert.ok(percents[i] >= percents[i - 1], `progress regressed: ${JSON.stringify(percents)}`);
    }
    assert.ok(percents.every((p) => p >= 1 && p <= 99), `unexpected percent range: ${JSON.stringify(percents)}`);

    // Scope format matches the large-library example (with thousands separators).
    assert.equal(
        work.formatRetagProgressLine({
            stripOnly: false,
            resumed: "",
            done: 4210,
            total: 191975,
            retagged: 380,
            skipped: 3830,
            missing: 0,
            errorCount: 0,
            progressSummary: "4210/191975 files, 187765 left, 2400 files/hour, ETA 3d 6h",
            albumFolder: "/music/Bastille/Bad Blood",
        }),
        "Retag: 4,210/191,975 files (380 retagged, 3,830 unchanged), 2,400 files/hour, ETA 3d 6h — Bad Blood",
    );
});

test("scope retag computes upfront total via COUNT(*) once at plan open", async (t) => {
    const artistRow = database.db.prepare("SELECT id, mbid FROM ArtistMetadata LIMIT 1").get() as { id: number; mbid: string };
    const recording = (database.db.prepare("SELECT id FROM Recordings LIMIT 1").get() as { id: number }).id;
    const expectedTotal = Number(database.db.prepare("SELECT COUNT(*) FROM TrackFiles WHERE artist_metadata_id = ? AND file_type = 'track'").pluck().get(artistRow.id));
    assert.ok(expectedTotal > 0);
    void recording;

    const commandId = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, {
        applyAll: true,
        artistId: artistRow.mbid,
    });
    const job = queue.CommandQueueManager.claimForExecution(commandId, "scope-progress", 60_000)!;
    const tags = await import("../mediafiles/audio-tag-service.js");
    t.mock.method(tags.AudioTagService, "createRetagSession", () => ({
        apply: async () => ({ retagged: 0, skipped: 1, missing: 0, errors: [] }),
        close: () => {},
    }));

    const updates: string[] = [];
    const baseCtx = context.buildHandlerContext();
    await retag(job, {
        ...baseCtx,
        updateCommandDescription(current, options) {
            if (options.description) updates.push(options.description);
            baseCtx.updateCommandDescription(current, options);
        },
    }, { kind: "scope", options: { artistId: artistRow.mbid } });

    assert.ok(updates.length >= 2);
    assert.ok(updates[0].startsWith(`Retag: 0/${expectedTotal.toLocaleString("en-US")} files (0 retagged, 0 unchanged)`), updates[0]);
});

test("flushes each album's embedded cover temp dir immediately after the album settles while keeping warnings", async (t) => {
    const artist = (database.db.prepare("SELECT id FROM ArtistMetadata LIMIT 1").get() as { id: number }).id;
    const recording = (database.db.prepare("SELECT id FROM Recordings LIMIT 1").get() as { id: number }).id;
    const insert = database.db.prepare(`INSERT INTO TrackFiles (
        artist_metadata_id, recording_id, canonical_release_group_mbid,
        file_path, filename, relative_path, library_root, extension, file_type, library_slot
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'flac', 'track', 'stereo')`);

    const makeJpeg = (dest: string) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const res = spawnSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=1",
            "-frames:v", "1", dest,
        ], { windowsHide: true, encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr);
    };

    const album1Dir = path.join(tempDir, "cover-flush-album-1");
    const album2Dir = path.join(tempDir, "cover-flush-album-2");
    const album3Dir = path.join(tempDir, "cover-flush-album-3");
    makeJpeg(path.join(album1Dir, "cover.jpg"));
    fs.mkdirSync(album2Dir, { recursive: true });
    // Corrupt JPEG header so resolveUsableAlbumCover records a warning.
    const corruptBytes = Buffer.alloc(32, 0);
    corruptBytes[0] = 0xff;
    corruptBytes[1] = 0xd8;
    corruptBytes[2] = 0xff;
    corruptBytes[3] = 0xc0;
    corruptBytes.writeUInt16BE(0x000b, 4);
    corruptBytes[6] = 0xf7;
    corruptBytes.writeUInt16BE(2000, 7);
    corruptBytes.writeUInt16BE(2000, 9);
    corruptBytes[11] = 1;
    fs.writeFileSync(path.join(album2Dir, "cover.jpg"), corruptBytes);
    // Point ArtworkSources at a blocked local address so repair fails fast without network I/O.
    database.db.prepare(`
        INSERT OR REPLACE INTO ArtworkSources (cover_entity, entity_id, cover_type, source_url, preference, fulfilled_by)
        VALUES ('Album', 'rg-cover-flush-2', 'cover', 'http://127.0.0.1:9/cover.jpg', 'canonical', 'canonical')
    `).run();
    makeJpeg(path.join(album3Dir, "cover.jpg"));

    const track1 = Number(insert.run(
        artist, recording, "rg-cover-flush-1",
        path.join(album1Dir, "01.flac"), "01.flac", "cover-flush-album-1/01.flac", tempDir,
    ).lastInsertRowid);
    const track2 = Number(insert.run(
        artist, recording, "rg-cover-flush-2",
        path.join(album2Dir, "01.flac"), "01.flac", "cover-flush-album-2/01.flac", tempDir,
    ).lastInsertRowid);
    const track3 = Number(insert.run(
        artist, recording, "rg-cover-flush-3",
        path.join(album3Dir, "01.flac"), "01.flac", "cover-flush-album-3/01.flac", tempDir,
    ).lastInsertRowid);

    const prevMetadata = config.getConfigSection("metadata");
    const prevQuality = config.getConfigSection("quality");
    config.updateConfig("metadata", { ...prevMetadata, write_audio_tags_policy: "all_files", album_cover_resolution: 600 });
    config.updateConfig("quality", { ...prevQuality, embed_cover: true });

    const createdCoverDirs: string[] = [];
    const origMkdtempSync = fs.mkdtempSync.bind(fs);
    t.mock.method(fs, "mkdtempSync", (prefix: string, options?: fs.EncodingOption) => {
        const dir = origMkdtempSync(prefix, options as never) as string;
        if (path.basename(dir).startsWith("discogenius-embedded-cover-")) createdCoverDirs.push(dir);
        return dir;
    });

    const tags = await import("../mediafiles/audio-tag-service.js");
    const realCreateRetagSession = tags.AudioTagService.createRetagSession.bind(tags.AudioTagService);
    let album1Dirs: string[] = [];
    let album3Dirs: string[] = [];
    let warmCall = 0;

    t.mock.method(tags.AudioTagService, "createRetagSession", () => {
        const real = realCreateRetagSession();
        return {
            ...real,
            warmAlbumCovers: async (fileIds: number[]) => {
                warmCall += 1;
                if (warmCall === 2) {
                    // Album 1 has already settled; its temp cover dir must already be gone mid-run.
                    assert.ok(album1Dirs.length >= 1, "expected album 1 to create an embedded cover temp dir");
                    const leaked = album1Dirs.filter(dir => fs.existsSync(dir));
                    assert.deepEqual(leaked, [], `album 1 cover temp dir leaked into album 2: ${leaked.join(", ")}`);
                }
                const beforeCount = createdCoverDirs.length;
                await real.warmAlbumCovers(fileIds);
                const createdNow = createdCoverDirs.slice(beforeCount);
                if (warmCall === 1) {
                    album1Dirs = createdNow;
                    assert.ok(album1Dirs.length >= 1, "expected warmAlbumCovers for album 1 to prepare a temp dir");
                } else if (warmCall === 3) {
                    album3Dirs = createdNow;
                    assert.ok(album3Dirs.length >= 1, "expected warmAlbumCovers for album 3 to prepare a temp dir");
                }
            },
        };
    });

    try {
        const commandId = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { ids: [track1, track2, track3] });
        const job = queue.CommandQueueManager.claimForExecution(commandId, "cover-flush", 60_000)!;
        const result = await retag(job, context.buildHandlerContext(), () => [track1, track2, track3]);
        assert.equal(warmCall, 3);
        assert.equal(result.missing, 3);
        assert.deepEqual(result.errors, []);
        assert.ok(
            (result.warnings ?? []).some(w => /unreadable/i.test(w)),
            `expected album 2 cover warning to survive flushAlbum, got: ${JSON.stringify(result.warnings)}`,
        );
        for (const dir of [...album1Dirs, ...album3Dirs]) {
            assert.equal(fs.existsSync(dir), false, `cover temp dir was not removed: ${dir}`);
        }
    } finally {
        config.updateConfig("metadata", prevMetadata);
        config.updateConfig("quality", prevQuality);
        database.db.prepare("DELETE FROM TrackFiles WHERE id IN (?, ?, ?)").run(track1, track2, track3);
        database.db.prepare("DELETE FROM ArtworkSources WHERE entity_id = 'rg-cover-flush-2'").run();
    }
});

test("scope nextScopeAlbum uses an O(1) cursor lookup without scanning CommandFileWork and keeps identical order across restarts", async (t) => {
    const scopeArtistId = Number(database.db.prepare(
        "INSERT INTO ArtistMetadata (mbid, name) VALUES ('scope-cursor-artist', 'Scope Cursor Artist')",
    ).run().lastInsertRowid);
    const recording = (database.db.prepare("SELECT id FROM Recordings LIMIT 1").get() as { id: number }).id;
    const insert = database.db.prepare(`INSERT INTO TrackFiles (
        artist_metadata_id, recording_id, file_path, filename, relative_path, library_root, extension, file_type, library_slot
    ) VALUES (?, ?, ?, ?, ?, ?, 'flac', 'track', 'stereo')`);
    const createdIds: number[] = [];
    for (const folder of ["scope-ord-01", "scope-ord-02", "scope-ord-03", "scope-ord-04"]) {
        for (const idx of [1, 2]) {
            const name = `0${idx}.flac`;
            const filePath = path.join(tempDir, folder, name);
            createdIds.push(Number(insert.run(scopeArtistId, recording, filePath, name, `${folder}/${name}`, tempDir).lastInsertRowid));
        }
    }

    const tags = await import("../mediafiles/audio-tag-service.js");
    const capturePrepareSql = () => {
        const prepared: string[] = [];
        const origPrepare = Database.prototype.prepare;
        Database.prototype.prepare = (function patchedPrepare(this: Database.Database, sql: string) {
            prepared.push(sql);
            return origPrepare.call(this, sql);
        }) as typeof Database.prototype.prepare;
        return {
            prepared,
            restore: () => { Database.prototype.prepare = origPrepare; },
        };
    };

    try {
        t.mock.method(tags.AudioTagService, "createRetagSession", () => ({
            apply: async () => ({ retagged: 0, skipped: 1, missing: 0, errors: [] }),
            close: () => {},
        }));

        // Run 1: uninterrupted scope retag across 4 albums.
        const cmd1 = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { applyAll: true, artistId: "scope-cursor-artist" });
        const job1 = queue.CommandQueueManager.claimForExecution(cmd1, "scope-uninterrupted", 60_000)!;
        const cap1 = capturePrepareSql();
        try {
            const res1 = await retag(job1, context.buildHandlerContext(), { kind: "scope", options: { artistId: "scope-cursor-artist" } });
            assert.equal(res1.skipped, 8);
        } finally {
            cap1.restore();
        }
        assert.equal(
            cap1.prepared.filter(sql => /MAX\s*\(\s*done\.file_path\s*\)/i.test(sql)).length,
            0,
            "nextScopeAlbum must not scan CommandFileWork via MAX(done.file_path)",
        );
        const expectedOrder = (database.db.prepare(
            "SELECT track_file_id FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal",
        ).all(cmd1) as Array<{ track_file_id: number }>).map(row => row.track_file_id);
        assert.equal(expectedOrder.length, 8);

        // Verify cold nextScopeAlbum cursor lookup uses an O(1) descending ordinal lookup (no MAX scan, no temp B-tree).
        const cmdPlanCheck = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { applyAll: true, artistId: "scope-cursor-artist" });
        const jobPlanCheck = queue.CommandQueueManager.claimForExecution(cmdPlanCheck, "scope-plan-check", 60_000)!;
        records.CommandFileWorkRepository.openPlan(cmdPlanCheck, jobPlanCheck.worker_id!, work.retagPlanRevision(), "retag");
        records.CommandFileWorkRepository.appendAlbum(
            cmdPlanCheck,
            jobPlanCheck.worker_id!,
            records.CommandFileWorkRepository.prepare(expectedOrder.slice(0, 4)),
        );
        const capCold = capturePrepareSql();
        let coldNext: ReturnType<typeof tags.AudioTagService.nextScopeAlbum> = null;
        try {
            coldNext = tags.AudioTagService.nextScopeAlbum(cmdPlanCheck, 1, { artistId: "scope-cursor-artist" }, false);
        } finally {
            capCold.restore();
        }
        assert.deepEqual(coldNext?.ids, expectedOrder.slice(4, 6));
        assert.equal(
            capCold.prepared.filter(sql => /MAX\s*\(\s*done\.file_path\s*\)/i.test(sql)).length,
            0,
            "cold nextScopeAlbum must not run MAX(done.file_path)",
        );
        const cursorSql = capCold.prepared.find(sql => /FROM CommandFileWork work/i.test(sql) && /ORDER BY work\.ordinal DESC/i.test(sql));
        assert.ok(cursorSql, "expected O(1) ORDER BY work.ordinal DESC cursor query on cold nextScopeAlbum");
        const explainRows = (database.db.prepare(`EXPLAIN QUERY PLAN ${cursorSql}`).all(cmdPlanCheck, 1) as Array<{ detail: string }>)
            .map(row => row.detail)
            .join("\n");
        assert.match(explainRows, /SEARCH work USING/i, explainRows);
        assert.doesNotMatch(explainRows, /TEMP B-TREE/i, explainRows);

        // Run 2: interrupt after 2 albums settled (plan_complete = 0), reopen DB, and resume.
        const cmd2 = queue.CommandQueueManager.push(queue.CommandNames.RetagFiles, { applyAll: true, artistId: "scope-cursor-artist" });
        const job2 = queue.CommandQueueManager.claimForExecution(cmd2, "scope-restart-1", 60_000)!;
        const abortCtx = context.buildHandlerContext();
        abortCtx.yieldToEventLoop = async () => {
            const p = records.CommandFileWorkRepository.get(cmd2);
            if (p && p.cursor >= 4) throw new Error("simulated crash after 2 albums");
        };
        await assert.rejects(
            retag(job2, abortCtx, { kind: "scope", options: { artistId: "scope-cursor-artist" } }),
            /simulated crash after 2 albums/,
        );
        const midPlan = records.CommandFileWorkRepository.get(cmd2)!;
        assert.equal(midPlan.plan_complete, 0);
        assert.equal(midPlan.cursor, 4);
        assert.equal(queue.CommandQueueManager.recoverOwnedCommand({
            id: cmd2, workerId: job2.worker_id!, reason: "process interrupted", maxAttempts: 5, retryDelayMs: 0,
        }).outcome, "requeued");
        database.dbModule.closeDatabase();
        database.dbModule.initDatabase();

        const resumedJob = queue.CommandQueueManager.claimForExecution(cmd2, "scope-restart-2", 60_000)!;
        const capResume = capturePrepareSql();
        try {
            const res2 = await retag(resumedJob, context.buildHandlerContext(), { kind: "scope", options: { artistId: "scope-cursor-artist" } });
            assert.equal(res2.skipped, 8);
        } finally {
            capResume.restore();
        }
        assert.equal(
            capResume.prepared.filter(sql => /MAX\s*\(\s*done\.file_path\s*\)/i.test(sql)).length,
            0,
            "resumed scope retag must not scan CommandFileWork via MAX(done.file_path)",
        );
        const resumeCursorQueries = capResume.prepared.filter(sql => /ORDER BY work\.ordinal DESC/i.test(sql));
        assert.ok(resumeCursorQueries.length <= 1, `expected at most 1 cold cursor lookup on resume, got ${resumeCursorQueries.length}`);

        const resumedOrder = (database.db.prepare(
            "SELECT track_file_id FROM CommandFileWork WHERE command_id = ? ORDER BY ordinal",
        ).all(cmd2) as Array<{ track_file_id: number }>).map(row => row.track_file_id);
        assert.deepEqual(resumedOrder, expectedOrder);
        const finalPlan = records.CommandFileWorkRepository.get(cmd2)!;
        assert.equal(finalPlan.plan_complete, 1);
        assert.equal(finalPlan.cursor, 8);
        assert.equal(finalPlan.total, 8);
    } finally {
        database.db.prepare("DELETE FROM TrackFiles WHERE artist_metadata_id = ?").run(scopeArtistId);
        database.db.prepare("DELETE FROM ArtistMetadata WHERE id = ?").run(scopeArtistId);
    }
});
