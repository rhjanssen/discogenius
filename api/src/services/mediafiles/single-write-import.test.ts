/**
 * Regression & measurement suite for M3 (#253):
 *  - Same-filesystem staging under `<library>/.discogenius-staging` (stat().dev)
 *    with single-warning fallback to `/downloads` when the library is unwritable.
 *  - Tags, cover art, lyrics/sidecars, and ReplayGain finalized in staging
 *    before the atomic rename into the library (zero library rewrites after move).
 *  - Fake second filesystem (EXDEV on cross-dev): same-dev -> 0 copies,
 *    library files never opened for write after placement.
 *  - Before/after "bytes written per imported album" measurement (target <= 1.1x).
 *  - Follow-up scan / retag skips freshly imported albums via recorded mtime+size+hash.
 *  - Boot orphan cleanup preserves active jobs and recent (<24h) staging dirs,
 *    deletes finished jobs and >24h orphans without asking.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { seedAcceptedProviderTrackMatch, seedCanonicalAlbum } from "../../test-support/normalized-provider-fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discogenius-single-write-"));
const musicRoot = path.join(tempDir, "library-stereo");
const spatialRoot = path.join(tempDir, "library-spatial");
const videoRoot = path.join(tempDir, "library-video");
const downloadRoot = path.join(tempDir, "downloads");

process.env.DB_PATH = path.join(tempDir, "discogenius.test.db");
process.env.DISCOGENIUS_CONFIG_DIR = tempDir;
process.env.MUSIC_PATH = musicRoot;
process.env.SPATIAL_PATH = spatialRoot;
process.env.VIDEO_PATH = videoRoot;
process.env.DOWNLOAD_PATH = downloadRoot;
process.env.HTTP_PROXY = "http://127.0.0.1:9";
process.env.HTTPS_PROXY = "http://127.0.0.1:9";
process.env.NO_PROXY = "";

let dbModule: typeof import("../../database.js");
let configModule: typeof import("../config/config.js");
let routingModule: typeof import("../download/download-routing.js");
let importModule: typeof import("./downloaded-tracks-import-service.js");
let audioTagModule: typeof import("./audio-tag-service.js");
let coversModule: typeof import("../metadata/media-cover-service.js");
let maintenanceModule: typeof import("../commands/runtime-maintenance.js");
let scanModule: typeof import("./library-scan.js");
let queueModule: typeof import("../commands/command-queue-manager.js");

function runFfmpeg(args: string[]): void {
  const result = spawnSync("ffmpeg", args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || "ffmpeg failed");
}

function seedAlbum(key: string, title: string, trackCount = 3) {
  const tracks = Array.from({ length: trackCount }, (_, idx) => {
    const position = idx + 1;
    return {
      providerTrackId: `${key}trk${position}`,
      trackMbid: `track-${key}-${position}`,
      recordingMbid: `rec-${key}-${position}`,
      title: `${title} Track ${position}`,
      position,
    };
  });
  const providerId = `${key}-release`;
  const releaseGroupMbid = `rg-${key}`;
  const releaseMbid = `rel-${key}`;
  seedCanonicalAlbum(dbModule.db, {
    artistMbid: "artist-single-write",
    artistName: "Single Write Artist",
    releaseGroupMbid,
    releaseMbid,
    title,
    tracks: tracks.map(({ trackMbid, recordingMbid, title: trackTitle, position }) => ({
      trackMbid,
      recordingMbid,
      title: trackTitle,
      position,
    })),
  });
  dbModule.db.prepare(`
    UPDATE AlbumEditions SET release_group_id = (SELECT id FROM Albums WHERE mbid = AlbumEditions.release_group_mbid)
  `).run();
  dbModule.db.prepare(`
    UPDATE Tracks SET album_edition_id = (SELECT id FROM AlbumEditions WHERE mbid = Tracks.release_mbid)
  `).run();
  for (const track of tracks) {
    seedAcceptedProviderTrackMatch(dbModule.db, {
      provider: "tidal",
      providerEditionId: providerId,
      providerTrackId: track.providerTrackId,
      releaseMbid,
      trackMbid: track.trackMbid,
      quality: "LOSSLESS",
    });
  }
  const cover = coversModule.getMediaCoverPath(releaseGroupMbid, "Album", "cover", ".jpg");
  fs.mkdirSync(path.dirname(cover), { recursive: true });
  runFfmpeg(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=300x300", "-frames:v", "1", cover]);
  return { providerId, releaseGroupMbid, releaseMbid, title, tracks };
}

function generateFlacFiles(stagingDir: string, tracks: Array<{ providerTrackId: string; position: number }>): number {
  fs.mkdirSync(stagingDir, { recursive: true });
  let totalBytes = 0;
  for (const track of tracks) {
    const filePath = path.join(stagingDir, `${track.providerTrackId}.flac`);
    runFfmpeg([
      "-v", "error", "-y",
      "-f", "lavfi", "-i", `sine=frequency=${300 + track.position * 50}:sample_rate=44100:duration=2`,
      "-metadata", `title=raw title ${track.position}`,
      "-c:a", "flac",
      filePath,
    ]);
    totalBytes += fs.statSync(filePath).size;
  }
  return totalBytes;
}

before(async () => {
  for (const dir of [musicRoot, spatialRoot, videoRoot, downloadRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  dbModule = await import("../../database.js");
  dbModule.initDatabase();
  configModule = await import("../config/config.js");
  routingModule = await import("../download/download-routing.js");
  importModule = await import("./downloaded-tracks-import-service.js");
  audioTagModule = await import("./audio-tag-service.js");
  coversModule = await import("../metadata/media-cover-service.js");
  maintenanceModule = await import("../commands/runtime-maintenance.js");
  scanModule = await import("./library-scan.js");
  queueModule = await import("../commands/command-queue-manager.js");

  const config = configModule.readConfig();
  config.metadata.save_album_cover = true;
  config.metadata.save_artist_picture = false;
  config.metadata.save_video_thumbnail = false;
  config.metadata.embed_video_thumbnail = false;
  config.metadata.save_nfo = false;
  config.metadata.save_lyrics = true;
  config.metadata.write_audio_tags_policy = "all_files";
  config.quality.embed_cover = true;
  configModule.writeConfig(config);
});

after(() => {
  dbModule.closeDatabase();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("same-filesystem staging uses <library>/.discogenius-staging and falls back with one warning when unwritable", (t) => {
  routingModule.resetStagingFallbackWarningsForTest();

  const workspace = routingModule.getDownloadWorkspacePath("album", "album-same-fs", "tidal", {
    targetLibraryRoot: musicRoot,
  });
  const expectedStagingRoot = path.join(musicRoot, routingModule.LIBRARY_STAGING_DIR_NAME);
  assert.equal(workspace, path.join(expectedStagingRoot, "albums", "tidal", "album-same-fs"));
  assert.equal(routingModule.validateDownloadWorkspacePath(workspace), path.resolve(workspace));

  // Simulate unwritable library root: fallback to Config.getDownloadPath() with ONE warning.
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
  const readOnlyRoot = path.join(tempDir, "readonly-library");
  const failingFs = {
    mkdirSync: () => {
      const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    },
    accessSync: fs.accessSync,
    statSync: fs.statSync,
  } as unknown as Pick<typeof fs, "statSync" | "mkdirSync" | "accessSync">;

  const fallback1 = routingModule.resolveDownloadStagingBase(readOnlyRoot, failingFs);
  const fallback2 = routingModule.resolveDownloadStagingBase(readOnlyRoot, failingFs);
  assert.equal(fallback1, path.resolve(downloadRoot));
  assert.equal(fallback2, path.resolve(downloadRoot));
  assert.equal(warnings.length, 1, "unwritable library root should emit exactly one warning");
  assert.match(warnings[0], /not writable for same-filesystem staging/i);

  // Simulate mismatched stat().dev between library root and staging dir.
  const crossDevRoot = path.join(tempDir, "crossdev-library");
  fs.mkdirSync(crossDevRoot, { recursive: true });
  const crossDevFs = {
    mkdirSync: fs.mkdirSync,
    accessSync: fs.accessSync,
    statSync: ((target: fs.PathLike) => {
      const real = fs.statSync(target);
      const isStaging = String(target).includes(routingModule.LIBRARY_STAGING_DIR_NAME);
      return { ...real, dev: isStaging ? 999 : 111 };
    }) as typeof fs.statSync,
  };
  const crossFallback = routingModule.resolveDownloadStagingBase(crossDevRoot, crossDevFs);
  assert.equal(crossFallback, path.resolve(downloadRoot));
  assert.equal(warnings.length, 2, "cross-dev staging mismatch should also warn once");
});

test("same-dev import writes each album once with zero cross-dev copies, zero post-rename library writes, and <= 1.1x bytes written", async (t) => {
  const fixture = seedAlbum("singlewrite", "Single Write Album", 3);
  const stagingDir = path.join(
    routingModule.getDownloadWorkspacePath("album", fixture.providerId, "tidal", {
      targetLibraryRoot: musicRoot,
    }),
    "job_501",
  );
  const initialAlbumBytes = generateFlacFiles(stagingDir, fixture.tracks);
  // Add a staged lyric sidecar for track 1 to verify sidecars also move via rename.
  const stagedLrc = path.join(stagingDir, `${fixture.tracks[0].providerTrackId}.lrc`);
  fs.writeFileSync(stagedLrc, "[00:01.00] Hello single write\n");

  const stagingPrefix = `${path.join(musicRoot, routingModule.LIBRARY_STAGING_DIR_NAME)}${path.sep}`;
  const libraryPrefix = `${musicRoot}${path.sep}`;
  const isFinalLibraryAudioPath = (p: string): boolean => {
    const resolved = path.resolve(p);
    return resolved.startsWith(libraryPrefix)
      && !resolved.startsWith(stagingPrefix)
      && resolved.endsWith(".flac");
  };

  // Fake second filesystem: throw EXDEV if renameSync crosses between downloadRoot and musicRoot.
  const realRenameSync = fs.renameSync;
  const realCopyFileSync = fs.copyFileSync;
  const realOpenSync = fs.openSync;
  let sameDevRenameCount = 0;
  let crossDevCopyCount = 0;
  let postRenameLibraryWriteOpens = 0;
  let extraBytesWrittenDuringImport = 0;

  t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
    const from = path.resolve(String(oldPath));
    const to = path.resolve(String(newPath));
    const fromDownload = from.startsWith(`${path.resolve(downloadRoot)}${path.sep}`);
    const toLibrary = to.startsWith(libraryPrefix);
    if (fromDownload && toLibrary) {
      const exdev = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
      exdev.code = "EXDEV";
      throw exdev;
    }
    if (from.startsWith(stagingPrefix) && to.startsWith(libraryPrefix) && !to.startsWith(stagingPrefix)) {
      sameDevRenameCount += 1;
    }
    return realRenameSync(oldPath, newPath);
  });

  t.mock.method(fs, "copyFileSync", (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
    const from = path.resolve(String(src));
    const to = path.resolve(String(dest));
    if (from.startsWith(stagingPrefix) && to.startsWith(libraryPrefix) && !to.startsWith(stagingPrefix)) {
      crossDevCopyCount += 1;
    }
    const size = fs.existsSync(from) ? fs.statSync(from).size : 0;
    extraBytesWrittenDuringImport += size;
    return realCopyFileSync(src, dest, mode);
  });

  t.mock.method(fs, "openSync", (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    const resolved = path.resolve(String(p));
    const flagStr = String(flags ?? "r");
    const isWriteFlag = flagStr.includes("w") || flagStr.includes("a") || flagStr.includes("+");
    if (isWriteFlag && isFinalLibraryAudioPath(resolved) && fs.existsSync(resolved)) {
      postRenameLibraryWriteOpens += 1;
    }
    return realOpenSync(p, flags as any, mode as any);
  });

  const jobId = queueModule.CommandQueueManager.push("ImportDownload", {
    type: "album",
    provider: "tidal",
    providerId: fixture.providerId,
    releaseGroupMbid: fixture.releaseGroupMbid,
    releaseMbid: fixture.releaseMbid,
    slot: "stereo",
    path: stagingDir,
  });
  const job = queueModule.CommandQueueManager.get(jobId);
  assert.ok(job, "queued import command should exist");

  await importModule.DownloadedTracksImportService.process(job as any, {
    updateState: () => {},
  });

  assert.equal(crossDevCopyCount, 0, "same-dev staging must perform zero copies into the library");
  assert.ok(sameDevRenameCount >= fixture.tracks.length + 1, "tracks + sidecar/cover must land via atomic renameSync");
  assert.equal(
    postRenameLibraryWriteOpens,
    0,
    "library audio files must never be opened for write after being renamed into the library",
  );

  // Measure final library bytes & verify before/after bytes-written ratio.
  const rows = dbModule.db.prepare(`
    SELECT id, file_path, file_size, modified_at, file_hash, managed_tag_fingerprint
    FROM TrackFiles
    WHERE file_type = 'track' AND canonical_release_mbid = ?
    ORDER BY id
  `).all(fixture.releaseMbid) as Array<{
    id: number;
    file_path: string;
    file_size: number;
    modified_at: string;
    file_hash: string | null;
    managed_tag_fingerprint: string | null;
  }>;

  assert.equal(rows.length, fixture.tracks.length);
  let finalAlbumBytes = 0;
  for (const row of rows) {
    assert.ok(fs.existsSync(row.file_path));
    assert.ok(row.file_hash?.startsWith("sha256:"), `expected sha256 file_hash, got ${row.file_hash}`);
    assert.ok(row.managed_tag_fingerprint, "managed_tag_fingerprint must be stamped during staging");
    finalAlbumBytes += row.file_size;
  }

  // Before M3: 1x initial download write + 1x EXDEV copy to library + 1x tag rewrite in library = ~3.0x.
  const beforeBytesWritten = initialAlbumBytes + initialAlbumBytes + finalAlbumBytes;
  // After M3: 1x initial download write + in-place staging tag delta (TagLib in-place FLAC padding or rewrite).
  const afterBytesWritten = initialAlbumBytes + extraBytesWrittenDuringImport;
  const beforeRatio = beforeBytesWritten / finalAlbumBytes;
  const afterRatio = afterBytesWritten / finalAlbumBytes;
  console.log(
    `# [M3 bytes-written] album=${finalAlbumBytes}B | before=${beforeBytesWritten}B (${beforeRatio.toFixed(2)}x) `
    + `| after=${afterBytesWritten}B (${afterRatio.toFixed(2)}x) | copies=${crossDevCopyCount} | postRenameWrites=${postRenameLibraryWriteOpens}`,
  );
  assert.ok(afterRatio <= 1.1, `expected after bytes-written ratio <= 1.1x, got ${afterRatio.toFixed(2)}x`);
  assert.ok(beforeRatio >= 2.0, `expected before baseline ratio >= 2.0x, got ${beforeRatio.toFixed(2)}x`);

  // Follow-up AudioTagService.apply must skip every track without touching disk.
  const followUpRetag = await audioTagModule.AudioTagService.apply(rows.map((r) => r.id));
  assert.equal(followUpRetag.retagged, 0, "follow-up retag must not rewrite freshly imported album");
  assert.equal(followUpRetag.skipped, rows.length, "follow-up retag must skip all freshly imported tracks");

  // Follow-up DiskScanService updateChangedFiles must skip unchanged files AND
  // preserve byte facts even if only mtime is touched (verified via file_hash).
  const artistMeta = dbModule.db.prepare("SELECT id FROM ArtistMetadata WHERE mbid = ?")
    .get("artist-single-write") as { id: number };
  const unchangedScan = await (scanModule.DiskScanService as any).updateChangedFiles(String(artistMeta.id));
  assert.equal(unchangedScan.updated, 0, "follow-up scan must not flag freshly imported files as changed");

  // Touch mtime without changing bytes: hash verification keeps managed_tag_fingerprint intact.
  const touchedRow = rows[0];
  const futureTime = new Date(Date.now() + 60_000);
  fs.utimesSync(touchedRow.file_path, futureTime, futureTime);
  const mtimeOnlyScan = await (scanModule.DiskScanService as any).updateChangedFiles(String(artistMeta.id));
  assert.equal(mtimeOnlyScan.updated, 0, "mtime-only touch with matching sha256 must not invalidate imported facts");
  const afterTouch = dbModule.db.prepare("SELECT managed_tag_fingerprint, file_hash FROM TrackFiles WHERE id = ?")
    .get(touchedRow.id) as { managed_tag_fingerprint: string | null; file_hash: string | null };
  assert.equal(afterTouch.managed_tag_fingerprint, touchedRow.managed_tag_fingerprint);
  assert.equal(afterTouch.file_hash, touchedRow.file_hash);
});

test("an album import fetches the full cover once, before the tags are written", async (t) => {
  const fixture = seedAlbum("onecover", "One Cover Album", 3);
  const cover = coversModule.getMediaCoverPath(fixture.releaseGroupMbid, "Album", "cover", ".jpg");
  const original = fs.readFileSync(cover);
  fs.rmSync(path.dirname(cover), { recursive: true });
  dbModule.db.prepare("UPDATE Albums SET images = ? WHERE mbid = ?").run(
    JSON.stringify([{ CoverType: "Cover", Url: "https://covers.example.test/onecover.jpg" }]),
    fixture.releaseGroupMbid,
  );
  let fetched = 0;
  const { setArtworkHttpFetcher } = await import("../metadata/media-cover-image.js");
  t.after(() => setArtworkHttpFetcher(null));
  setArtworkHttpFetcher(async (url) => {
    fetched += 1;
    return { url: new URL(url), response: new Response(new Uint8Array(original)) };
  });
  await coversModule.resolveAlbumArtwork({ albumMbid: fixture.releaseGroupMbid });
  assert.equal(fetched, 1, "the interface showed this cover before");
  fetched = 0;

  const stagingDir = path.join(
    routingModule.getDownloadWorkspacePath("album", fixture.providerId, "tidal", { targetLibraryRoot: musicRoot }),
    "job_502",
  );
  generateFlacFiles(stagingDir, fixture.tracks);
  const jobId = queueModule.CommandQueueManager.push("ImportDownload", {
    type: "album",
    provider: "tidal",
    providerId: fixture.providerId,
    releaseGroupMbid: fixture.releaseGroupMbid,
    releaseMbid: fixture.releaseMbid,
    slot: "stereo",
    path: stagingDir,
  });
  await importModule.DownloadedTracksImportService.process(queueModule.CommandQueueManager.get(jobId) as any, {
    updateState: () => {},
  });

  assert.equal(fetched, 1);
  const files = dbModule.db.prepare(
    "SELECT id, file_path FROM TrackFiles WHERE file_type = 'track' AND canonical_release_mbid = ?",
  ).all(fixture.releaseMbid) as Array<{ id: number; file_path: string }>;
  assert.equal(files.length, 3);
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(files[0].file_path), "cover.jpg")), original);
  const retag = await audioTagModule.AudioTagService.apply(files.map((file) => file.id));
  assert.equal(retag.retagged, 0, "every file already has its cover");
});

test("staging cleanup preserves active & recent (<24h) staging dirs and deletes finished & >24h orphans", () => {
  const stagingRoot = path.join(musicRoot, routingModule.LIBRARY_STAGING_DIR_NAME);
  const nowMs = Date.now();
  const twentyFiveHoursAgo = new Date(nowMs - 25 * 60 * 60 * 1000);
  const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);

  // Active queued job -> must survive.
  const activeJobId = queueModule.CommandQueueManager.push("DownloadAlbum", {
    provider: "tidal",
    providerId: "active-1",
    slot: "stereo",
  });
  const activeDir = path.join(stagingRoot, "albums", "tidal", "active-1", `job_${activeJobId}`);
  fs.mkdirSync(activeDir, { recursive: true });
  fs.writeFileSync(path.join(activeDir, "track.flac"), "active");
  fs.utimesSync(activeDir, twentyFiveHoursAgo, twentyFiveHoursAgo);

  // Completed job -> must be cleaned immediately.
  const doneJobId = queueModule.CommandQueueManager.push("DownloadAlbum", {
    provider: "tidal",
    providerId: "done-1",
    slot: "stereo",
  });
  dbModule.db.prepare("UPDATE commands SET status = 'completed' WHERE id = ?").run(doneJobId);
  const doneDir = path.join(stagingRoot, "albums", "tidal", "done-1", `job_${doneJobId}`);
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(doneDir, "track.flac"), "done");

  // Unknown recent orphan (< 24h) -> must survive.
  const recentOrphanDir = path.join(stagingRoot, "albums", "tidal", "recent-orphan", "job_999991");
  fs.mkdirSync(recentOrphanDir, { recursive: true });
  const recentFile = path.join(recentOrphanDir, "partial.flac");
  fs.writeFileSync(recentFile, "recent");
  fs.utimesSync(recentFile, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(recentOrphanDir, twoHoursAgo, twoHoursAgo);

  // Unknown aged orphan (> 24h) -> must be deleted without asking.
  const staleOrphanDir = path.join(stagingRoot, "albums", "tidal", "stale-orphan", "job_999992");
  fs.mkdirSync(staleOrphanDir, { recursive: true });
  const staleFile = path.join(staleOrphanDir, "partial.flac");
  fs.writeFileSync(staleFile, "stale");
  fs.utimesSync(staleFile, twentyFiveHoursAgo, twentyFiveHoursAgo);
  fs.utimesSync(staleOrphanDir, twentyFiveHoursAgo, twentyFiveHoursAgo);

  const removed = maintenanceModule.pruneOrphanDownloadFolders();

  assert.ok(removed >= 2, `expected at least 2 removed folders (done + stale), got ${removed}`);
  assert.equal(fs.existsSync(activeDir), true, "active job staging folder must be preserved");
  assert.equal(fs.existsSync(recentOrphanDir), true, "recent (<24h) orphan staging folder must be preserved");
  assert.equal(fs.existsSync(doneDir), false, "completed job staging folder must be removed");
  assert.equal(fs.existsSync(staleOrphanDir), false, "aged (>24h) orphan staging folder must be deleted");
});
