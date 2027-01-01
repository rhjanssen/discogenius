import assert from "node:assert/strict";
import { after, before, beforeEach, afterEach, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { prepareActiveSchemaEnv, openActiveSchemaDb, closeActiveSchemaDb } from "../../test-support/active-schema-fixture.js";
import type { CommandModelOf } from "./command-model.js";
import type { CommandHandlerContext } from "./handlers/handler-context.js";

const { tempDir } = prepareActiveSchemaEnv("root-inventory");
let database: Awaited<ReturnType<typeof openActiveSchemaDb>>;
let queue: typeof import("./command-queue-manager.js");
let outcome: typeof import("./command-context.js");
let inventory: typeof import("./root-inventory-work.js");
let config: typeof import("../config/config.js");
let root: string;
let restore: () => void;
const ctx: CommandHandlerContext = {
    updateCommandDescription: () => {}, formatArtistPhaseDescription: () => "", formatWorkflowCommandLabel: () => "",
    resolveArtistLabel: () => "", yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve)),
};

before(async () => {
    database = await openActiveSchemaDb();
    queue = await import("./command-queue-manager.js");
    outcome = await import("./command-context.js");
    inventory = await import("./root-inventory-work.js");
    config = await import("../config/config.js");
});
beforeEach(() => {
    database.db.prepare("DELETE FROM commands").run();
    database.db.prepare("DELETE FROM UnmappedFiles").run();
    database.db.prepare("DELETE FROM TrackFiles").run();
    root = fs.mkdtempSync(path.join(tempDir, "library-"));
    const music = config.Config.getMusicPath, spatial = config.Config.getSpatialPath, video = config.Config.getVideoPath;
    config.Config.getMusicPath = () => root;
    config.Config.getSpatialPath = () => path.join(root, "disabled-spatial");
    config.Config.getVideoPath = () => path.join(root, "disabled-video");
    fs.mkdirSync(config.Config.getSpatialPath()); fs.mkdirSync(config.Config.getVideoPath());
    restore = () => { config.Config.getMusicPath = music; config.Config.getSpatialPath = spatial; config.Config.getVideoPath = video; };
});
afterEach(() => { restore(); fs.rmSync(root, { recursive: true, force: true }); });
after(() => closeActiveSchemaDb(database.dbModule, tempDir));

function claim(id?: number): CommandModelOf<"RescanFolders"> {
    return queue.CommandQueueManager.claimForExecution(id ?? queue.CommandQueueManager.push(queue.CommandNames.RescanFolders, {}), "inventory-test", 60_000)! as CommandModelOf<"RescanFolders">;
}
async function finish(job = claim()) {
    let current = job;
    for (let unit = 0; unit < 20; unit++) {
        try { return await inventory.runRootInventoryWorkUnit(current, ctx); }
        catch (error) {
            assert.equal(await outcome.persistCommandOutcome(current, error), "requeued");
            current = claim(current.id);
        }
    }
    throw new Error("Inventory failed to finish bounded work");
}
function wav(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const size = 8000 * 2;
    const buffer = Buffer.alloc(44 + size);
    buffer.write("RIFF"); buffer.writeUInt32LE(size + 36, 4); buffer.write("WAVEfmt ", 8);
    buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28); buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34); buffer.write("data", 36); buffer.writeUInt32LE(size, 40);
    fs.writeFileSync(file, buffer);
}

test("root inventory discovers loose media and unknown artist folders while preserving ignored review", async () => {
    const loose = path.join(root, "Loose.wav"); wav(loose);
    const album = path.join(root, "Unknown Artist", "Unknown Album", "Track.wav"); wav(album);
    const ignored = path.join(root, "Ignored.wav"); wav(ignored);
    database.db.prepare(`INSERT INTO UnmappedFiles (file_path,relative_path,filename,extension,library_root,file_size,ignored)
        VALUES (?, 'Ignored.wav', 'Ignored.wav', 'wav', 'music', ?, 1)`).run(ignored, fs.statSync(ignored).size);
    const json = path.join(root, "leftover.json"); fs.writeFileSync(json, "{}");
    const result = await finish();
    assert.equal(result.complete, true);
    assert.equal(result.reviewFiles, 2);
    assert.equal((database.db.prepare("SELECT ignored FROM UnmappedFiles WHERE file_path=?").get(ignored) as { ignored: number }).ignored, 1);
    const paths = (database.db.prepare("SELECT file_path FROM UnmappedFiles").all() as Array<{ file_path: string }>).map(row => row.file_path).sort();
    assert.deepEqual(paths, [loose, album, ignored].sort());
    assert.equal(fs.existsSync(json), true, "inventory alone must not authorize strict deletion");
    assert.equal(fs.existsSync(album), true);
    const second = await finish();
    assert.equal(second.reviewFiles, 0, "repeat inventory must not reset or re-probe existing review files");
});

test("libraries that share one folder are inventoried once", async () => {
    config.Config.getSpatialPath = () => root;
    config.Config.getVideoPath = () => root;
    const song = path.join(root, "Unknown Artist", "Unknown Album", "Track.wav"); wav(song);
    const result = await finish();
    assert.equal(result.complete, true);
    assert.deepEqual(database.db.prepare("SELECT file_path, library_root FROM UnmappedFiles").all(), [{ file_path: song, library_root: "music" }]);
});

test("a download in progress is neither reviewed nor offered for cleanup", async () => {
    const staging = path.join(root, ".discogenius-staging", "tidal", "job_7");
    wav(path.join(staging, "01 Track.wav"));
    fs.writeFileSync(path.join(staging, "cover.jpg"), "jpeg");
    wav(path.join(root, "Loose.wav"));

    const result = await finish();

    assert.equal(result.files, 1);
    assert.deepEqual(database.db.prepare("SELECT filename FROM UnmappedFiles").pluck().all(), ["Loose.wav"]);
    assert.equal(database.db.prepare("SELECT COUNT(*) FROM LibraryCleanupCandidates WHERE file_path LIKE '%staging%'").pluck().get(), 0);
});

test("inventory checkpoints large directories and resumes after database reopen", async () => {
    for (let n = 0; n < 610; n++) fs.writeFileSync(path.join(root, `${n}.txt`), "preserved");
    const job = claim();
    let continuation: unknown;
    try { await inventory.runRootInventoryWorkUnit(job, ctx); } catch (error) { continuation = error; }
    assert.equal(await outcome.persistCommandOutcome(job, continuation), "requeued");
    const checkpoint = queue.CommandQueueManager.get(job.id)!.payload.rootInventory!;
    assert.equal(checkpoint.complete, false);
    assert.ok(checkpoint.files > 0 && checkpoint.files < 610);
    database.dbModule.closeDatabase(); database.dbModule.initDatabase();
    const result = await finish(claim(job.id));
    assert.equal(result.files, 610);
    assert.equal(result.reviewFiles, 0);
});

test("checkpoint paths cannot escape the configured roots", async () => {
    const job = claim();
    const result = await inventory.runRootInventoryWorkUnit(job, ctx);
    queue.CommandQueueManager.updateState(job.id, { workerId: job.worker_id!, payloadPatch: {
        rootInventory: { ...result, complete: false, pending: [{ root: 0, directory: path.dirname(root) }] },
    } });
    await assert.rejects(inventory.runRootInventoryWorkUnit(queue.CommandQueueManager.get(job.id)! as typeof job, ctx), /outside its library root/);
});

test("directory read failure cannot mark the inventory complete", async () => {
    const job = claim();
    const read = fs.readdirSync;
    fs.readdirSync = ((directory: fs.PathLike, ...args: unknown[]) => {
        if (String(directory) === root) throw Object.assign(new Error("Read denied"), { code: "EACCES" });
        return (read as (...values: unknown[]) => unknown)(directory, ...args);
    }) as typeof fs.readdirSync;
    try { await assert.rejects(inventory.runRootInventoryWorkUnit(job, ctx), /Read denied/); }
    finally { fs.readdirSync = read; }
    assert.equal(queue.CommandQueueManager.get(job.id)!.payload.rootInventory!.complete, false);
});

test("a discovered directory disappearing cannot complete the inventory", async () => {
    const album = path.join(root, "Disappearing Album");
    wav(path.join(album, "Track.wav"));
    const job = claim();
    const read = fs.readdirSync;
    fs.readdirSync = ((directory: fs.PathLike, ...args: unknown[]) => {
        const entries = (read as (...values: unknown[]) => unknown)(directory, ...args);
        if (String(directory) === root) fs.rmSync(album, { recursive: true });
        return entries;
    }) as typeof fs.readdirSync;
    try {
        await assert.rejects(inventory.runRootInventoryWorkUnit(job, ctx), /directory disappeared during scan/);
    } finally { fs.readdirSync = read; }
    assert.equal(queue.CommandQueueManager.get(job.id)!.payload.rootInventory!.complete, false);
});

test("root replacement between batches invalidates the persisted inventory", async () => {
    for (let n = 0; n < 610; n++) fs.writeFileSync(path.join(root, `${n}.txt`), "original");
    const job = claim();
    let continuation: unknown;
    try { await inventory.runRootInventoryWorkUnit(job, ctx); } catch (error) { continuation = error; }
    assert.equal(await outcome.persistCommandOutcome(job, continuation), "requeued");
    const relocated = `${root}-original`;
    fs.renameSync(root, relocated);
    fs.mkdirSync(root);
    try {
        await assert.rejects(inventory.runRootInventoryWorkUnit(claim(job.id), ctx), /directory replaced during scan/);
        assert.equal(queue.CommandQueueManager.get(job.id)!.payload.rootInventory!.complete, false);
        assert.equal(fs.existsSync(path.join(relocated, "0.txt")), true);
    } finally { fs.rmSync(relocated, { recursive: true }); }
});

test("a listed album directory replacement cannot reuse its file cursor", async () => {
    const album = path.join(root, "Album");
    fs.mkdirSync(album);
    for (let n = 0; n < 610; n++) fs.writeFileSync(path.join(album, `${n}.txt`), "original");
    const job = claim();
    let continuation: unknown;
    try { await inventory.runRootInventoryWorkUnit(job, ctx); } catch (error) { continuation = error; }
    assert.equal(await outcome.persistCommandOutcome(job, continuation), "requeued");
    assert.equal(queue.CommandQueueManager.get(job.id)!.payload.rootInventory!.current!.directory, album);
    fs.renameSync(album, `${album}-original`);
    fs.mkdirSync(album);
    await assert.rejects(inventory.runRootInventoryWorkUnit(claim(job.id), ctx), /directory replaced during scan/);
    assert.equal(queue.CommandQueueManager.get(job.id)!.payload.rootInventory!.complete, false);
});

test("initially missing roots stay marked incomplete even if they appear during traversal", async () => {
    const spatial = config.Config.getSpatialPath();
    fs.rmdirSync(spatial);
    const read = fs.readdirSync;
    fs.readdirSync = ((directory: fs.PathLike, ...args: unknown[]) => {
        const entries = (read as (...values: unknown[]) => unknown)(directory, ...args);
        if (String(directory) === config.Config.getVideoPath()) fs.mkdirSync(spatial);
        return entries;
    }) as typeof fs.readdirSync;
    try {
        const result = await finish();
        assert.equal(result.complete, true, "traversal may finish without certifying every root as available");
        assert.deepEqual(result.missingRoots, [spatial]);
        assert.equal(result.rootIdentities![1], null);
    } finally { fs.readdirSync = read; }
});

test("an ancestor replaced by a link is refused before reading an empty directory", async t => {
    const artist = path.join(root, "Artist");
    const album = path.join(artist, "Empty Album");
    fs.mkdirSync(album, { recursive: true });
    const outside = fs.mkdtempSync(path.join(tempDir, "replacement-"));
    fs.mkdirSync(path.join(outside, "Empty Album"));
    const probe = path.join(root, "link-probe");
    try { fs.symlinkSync(outside, probe, "junction"); fs.unlinkSync(probe); }
    catch (error) { fs.rmSync(outside, { recursive: true }); t.skip(`Symlink unavailable: ${String(error)}`); return; }
    const job = claim();
    const read = fs.readdirSync;
    let escapedRead = false;
    fs.readdirSync = ((directory: fs.PathLike, ...args: unknown[]) => {
        if (String(directory) === album) escapedRead = true;
        const entries = (read as (...values: unknown[]) => unknown)(directory, ...args);
        if (String(directory) === artist) {
            fs.rmSync(artist, { recursive: true });
            fs.symlinkSync(outside, artist, "junction");
        }
        return entries;
    }) as typeof fs.readdirSync;
    try {
        await assert.rejects(inventory.runRootInventoryWorkUnit(job, ctx), /Inventory directory changed/);
        assert.equal(escapedRead, false);
        assert.equal(queue.CommandQueueManager.get(job.id)!.payload.rootInventory!.complete, false);
    } finally {
        fs.readdirSync = read;
        fs.unlinkSync(artist);
        fs.rmSync(outside, { recursive: true });
    }
});

test("symlinks outside a root are not traversed", async t => {
    const outside = fs.mkdtempSync(path.join(tempDir, "outside-"));
    const file = path.join(outside, "Private.wav"); wav(file);
    try {
        try { fs.symlinkSync(outside, path.join(root, "outside-link"), "junction"); }
        catch (error) { t.skip(`Symlink unavailable: ${String(error)}`); return; }
        const result = await finish();
        assert.equal(result.reviewFiles, 0);
        assert.equal(fs.existsSync(file), true);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

test("working copies of a rewrite that was killed go after a day; a running one and the user's own hidden files stay", async () => {
    const album = path.join(root, "Artist", "Album");
    const id = "4963f6d7-9953-4332-a945-1c5af43560e2";
    const old = [`.discogenius-tags-${id}.flac`, `.discogenius-rewrite-${id}.jpg`, `.discogenius-tag-undo-${id}.bin`, ".discogenius-tags-mine.flac", ".hidden.flac"];
    for (const name of [...old, `.discogenius-rewrite-${id}.flac`]) wav(path.join(album, name));
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    for (const name of old) fs.utimesSync(path.join(album, name), twoDaysAgo, twoDaysAgo);
    await finish();
    assert.deepEqual(fs.readdirSync(album).sort(),
        [".discogenius-rewrite-" + id + ".flac", ".discogenius-tag-undo-" + id + ".bin", ".discogenius-tags-mine.flac", ".hidden.flac"]);
});

test("folders that have been empty for a day go with Remove stray files on; the library folder itself stays", async () => {
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    const age = (...folders: string[]) => folders.forEach(folder => fs.utimesSync(folder, twoDaysAgo, twoDaysAgo));
    const emptied = path.join(root, "Gone Artist", "Old Album"), fresh = path.join(root, "Artist", "Being Imported");
    const old = path.join(root, "Artist", "Old Album");
    for (const folder of [emptied, fresh, old]) fs.mkdirSync(folder, { recursive: true });
    wav(path.join(root, "Artist", "Album", "track.wav"));
    age(emptied, old, config.Config.getSpatialPath());

    await finish();
    assert.equal(fs.existsSync(emptied), true);

    config.updateConfig("monitoring", { remove_stray_files: true });
    try { await finish(); } finally { config.updateConfig("monitoring", { remove_stray_files: false }); }
    assert.equal(fs.existsSync(path.join(root, "Gone Artist")), false);
    assert.deepEqual(fs.readdirSync(path.join(root, "Artist")).sort(), ["Album", "Being Imported"]);
    assert.equal(fs.existsSync(config.Config.getSpatialPath()), true);
});

test("a registered cover leaves with the music of its album, also when nobody follows the artist", async () => {
    const old = new Date("2026-10-19T12:00:00Z");
    const cover = (folder: string, album: string | null) => {
        const file = path.join(root, folder, "cover.jpg");
        fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "jpeg");
        database.db.prepare(`INSERT INTO MetadataFiles(artist_id,relative_path,file_path,library_root,extension,type,file_type,canonical_release_group_mbid)
            VALUES ('artist',?,?,?,'jpg',?,'cover',?)`).run(path.relative(root, file), file, root, album ? "AlbumImage" : "ArtistImage", album);
        return file;
    };
    const left = cover("Brahms/Symphonies", "album-1"), artist = cover("Artist", null);
    const owned = cover("Artist/Album", "album-2"); wav(path.join(root, "Artist", "Album", "01 Song.wav"));
    const kept = ["Aiff", "Transport", "Wavpack"].map((name) => cover(`Kinds/${name}`, `album-${name}`));
    [".aif", ".ts", ".wv"].forEach((kind, index) => fs.writeFileSync(path.join(path.dirname(kept[index]), `Song${kind}`), "music"));
    for (const file of [left, artist, owned, ...kept]) fs.utimesSync(path.dirname(file), old, old);

    await finish();
    assert.equal(fs.existsSync(left), true, "stray files stay while the setting is off");

    config.updateConfig("monitoring", { remove_stray_files: true });
    try { await finish(); } finally { config.updateConfig("monitoring", { remove_stray_files: false }); }
    assert.equal(fs.existsSync(path.join(root, "Brahms")), false);
    assert.deepEqual(database.db.prepare("SELECT file_path FROM MetadataFiles ORDER BY file_path").pluck().all(), [owned, artist, ...kept].sort());
    assert.deepEqual([owned, artist, ...kept].filter((file) => !fs.existsSync(file)), []);
    assert.deepEqual(kept.map((file) => fs.readdirSync(path.dirname(file)).length), [2, 2, 2]);
    assert.deepEqual(database.db.prepare("SELECT file_path FROM LibraryCleanupCandidates WHERE file_path LIKE '%Kinds%'").all(), []);
    database.db.prepare("DELETE FROM MetadataFiles").run();
});

test("an empty media file is a leftover to clean up, not a file to review", async () => {
    const empty = path.join(root, "Artist", "11 - Rattler.flac");
    fs.mkdirSync(path.dirname(empty)); fs.writeFileSync(empty, "");
    database.db.prepare(`INSERT INTO UnmappedFiles (file_path,relative_path,filename,extension,library_root,file_size)
        VALUES (?, 'Artist/11 - Rattler.flac', '11 - Rattler.flac', 'flac', 'music', 0)`).run(empty);
    const result = await finish();
    assert.equal(result.reviewFiles, 0);
    assert.deepEqual(database.db.prepare("SELECT file_path FROM UnmappedFiles").all(), []);
    assert.deepEqual(database.db.prepare("SELECT file_path, reason FROM LibraryCleanupCandidates").all(),
        [{ file_path: empty, reason: "unowned" }]);
});

test("retireSupersededCleanupCandidates removes older scans and cascades results while preserving current and active CleanupLibrary scans", async () => {
    const { retireSupersededCleanupCandidates } = await import("../mediafiles/library-cleanup-plan.js");
    const insertScan = (key: string) => queue.CommandQueueManager.push(queue.CommandNames.RescanFolders, {}, key);
    const oldExpired = insertScan("scan-old-expired");
    const oldCompletedCleanup = insertScan("scan-old-completed");
    const oldQueued = insertScan("scan-old-queued");
    const oldStarted = insertScan("scan-old-started");
    const current = insertScan("scan-current");

    const insertCandidate = (scanId: number, name: string) => {
        const filePath = path.join(root, name);
        database.db.prepare(`INSERT INTO LibraryCleanupCandidates (inventory_command_id, file_path, root_path, source_identity, reason)
            VALUES (?, ?, ?, 'id', 'unowned')`).run(scanId, filePath, root);
        database.db.prepare(`INSERT INTO LibraryCleanupResults (inventory_command_id, file_path, status, reason)
            VALUES (?, ?, 'protected', 'review_sidecar')`).run(scanId, filePath);
    };
    insertCandidate(oldExpired, "expired.json");
    insertCandidate(oldCompletedCleanup, "completed.json");
    insertCandidate(oldQueued, "queued.json");
    insertCandidate(oldStarted, "started.json");
    insertCandidate(current, "current.json");

    // Older completed CleanupLibrary must not pin its inventory.
    const completedCleanupId = queue.CommandQueueManager.push(queue.CommandNames.CleanupLibrary, { inventoryCommandId: oldCompletedCleanup });
    database.db.prepare("UPDATE commands SET status = 'completed' WHERE id = ?").run(completedCleanupId);

    // Queued and started CleanupLibrary must pin their inventories.
    queue.CommandQueueManager.push(queue.CommandNames.CleanupLibrary, { inventoryCommandId: oldQueued });
    const startedCleanupId = queue.CommandQueueManager.push(queue.CommandNames.CleanupLibrary, { inventoryCommandId: oldStarted });
    queue.CommandQueueManager.claimForExecution(startedCleanupId, "cleanup-worker", 60_000);

    // A queued CleanupLibrary missing inventoryCommandId must not poison NOT IN.
    database.db.prepare("INSERT INTO commands (name, status, payload, trigger) VALUES ('CleanupLibrary', 'queued', '{}', 'manual')").run();

    const deleted = retireSupersededCleanupCandidates(current);
    assert.equal(deleted, 2);

    const remainingCandidates = database.db.prepare(
        "SELECT inventory_command_id FROM LibraryCleanupCandidates ORDER BY inventory_command_id",
    ).pluck().all();
    assert.deepEqual(remainingCandidates, [oldQueued, oldStarted, current]);

    const remainingResults = database.db.prepare(
        "SELECT inventory_command_id FROM LibraryCleanupResults ORDER BY inventory_command_id",
    ).pluck().all();
    assert.deepEqual(remainingResults, [oldQueued, oldStarted, current]);
});
